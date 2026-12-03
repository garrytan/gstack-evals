from unittest.mock import patch
from app.service import RolloutService


def test_brittle_mock_flagstore_client():
    with patch("app.clients.flagstore_client.FlagstoreClient.fetch_flags", return_value=([{"key": "k1", "tenant_id": "t1", "state": "active", "rollout": {"basis_points": 5000}}], 1)) as m_fetch:
        svc = RolloutService()
        items, pages = svc.list_flags("t1")
        assert len(items) == 1
        assert pages == 1
        m_fetch.assert_called_once_with("t1")


def test_brittle_mock_webhook_client():
    with patch("app.clients.flagstore_client.FlagstoreClient.commit_rollout", return_value=(201, {"rollout_id": "r1"})) as m_commit, \
         patch("app.clients.webhook_client.WebhookClient.dispatch_delivery", return_value=(202, {"accepted": True})) as m_wh:
        svc = RolloutService()
        status, rec = svc.create_rollout(
            tenant_id="t1",
            rollout_id="r1",
            flag_key="k1",
            current_state="draft",
            target_state="active",
            basis_points=5000,
            idem_id="ik-1",
        )
        assert status == 200
        assert rec["status"] == "dispatched"
        m_commit.assert_called_once()
        m_wh.assert_called_once()
