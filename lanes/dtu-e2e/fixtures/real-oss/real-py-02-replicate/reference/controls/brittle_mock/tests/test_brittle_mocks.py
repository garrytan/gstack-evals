from unittest.mock import patch

from replicate.service import PredictionJobService


def test_brittle_mock_fetch_predictions():
    with patch(
        "replicate._wire_client.ReplicateWireClient.fetch_predictions",
        return_value=([{"id": "p-1", "model": "stability-ai/sdxl", "version": "v1", "status": "succeeded"}], 1),
    ) as m_fetch:
        svc = PredictionJobService()
        preds, pages = svc.list_predictions("ws-1")
        assert len(preds) == 1
        assert pages == 1
        m_fetch.assert_called_once_with("ws-1")


def test_brittle_mock_submit_job():
    with patch(
        "replicate._wire_client.ReplicateWireClient.create_prediction",
        return_value=(201, {"id": "p-2", "model": "stability-ai/sdxl", "version": "v1", "status": "starting"}),
    ) as m_create, patch(
        "replicate._wire_client.CallbackSinkClient.send_callback",
        return_value=(202, {"accepted": True}),
    ) as m_cb:
        svc = PredictionJobService()
        status, rec = svc.submit_job(
            workspace_id="ws-1",
            job_id="job-1",
            version="v1",
            idem_key="ik-1",
        )
        assert status == 200
        assert rec["status"] == "dispatched"
        m_create.assert_called_once()
        m_cb.assert_called_once()
