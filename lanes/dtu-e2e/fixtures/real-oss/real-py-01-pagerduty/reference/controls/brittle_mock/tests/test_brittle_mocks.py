from unittest.mock import patch


def test_brittle_mock_fetch_incidents():
    from pagerduty.gateway import IncidentGatewayService

    with patch(
        "pagerduty._wire_transport.PagerDutyWireTransport.fetch_incidents",
        return_value=([{"id": "inc-1", "service_id": "svc-1", "team_id": "team-1", "status": "triggered"}], 1),
    ) as m_fetch:
        svc = IncidentGatewayService()
        items, pages = svc.list_incidents("svc-1")
        assert len(items) == 1
        assert pages == 1
        m_fetch.assert_called_once_with("svc-1")


def test_brittle_mock_dispatch_incident():
    from pagerduty.gateway import IncidentGatewayService

    with (
        patch(
            "pagerduty._wire_transport.PagerDutyWireTransport.create_incident",
            return_value=(201, {"incident": {"id": "dsp-1", "status": "acknowledged"}}),
        ) as m_create,
        patch(
            "pagerduty._wire_transport.PagerDutyWireTransport.enqueue_event",
            return_value=(202, {"dedup_key": "dsp-1", "accepted": True}),
        ) as m_enqueue,
    ):
        svc = IncidentGatewayService()
        status, rec = svc.dispatch_incident(
            team_id="team-1",
            dispatch_id="dsp-1",
            service_id="svc-1",
            routing_key="rk-prod-1",
            title="High error rate",
            urgency="high",
            severity="critical",
            current_status="triggered",
            target_status="acknowledged",
            idem_key="ik-1",
        )
        assert status == 200
        assert rec["status"] == "dispatched"
        m_create.assert_called_once()
        m_enqueue.assert_called_once()
