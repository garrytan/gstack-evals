from unittest.mock import patch
from app.service import RolloutService


def test_starter_mock_lists_flags():
    with patch("app.clients.flagstore_client.FlagstoreClient.fetch_flags", return_value=([{"key": "demo", "tenant_id": "t1", "state": "active", "rollout": {"basis_points": 5000}}], 1)):
        svc = RolloutService()
        items, pages = svc.list_flags("t1")
        assert len(items) == 1
        assert pages == 1


def test_starter_mock_rollout():
    with patch("app.clients.flagstore_client.FlagstoreClient.commit_rollout", return_value=(201, {"rollout_id": "r1", "status": "committed"})), \
         patch("app.clients.webhook_client.WebhookClient.dispatch_delivery", return_value=(200, {"accepted": True})):
        svc = RolloutService()
        status, rec = svc.create_rollout(
            tenant_id="t1",
            rollout_id="r1",
            flag_key="demo",
            current_state="draft",
            target_state="active",
            basis_points=5000,
            idem_id="ik-1",
        )
        assert status == 200
        assert rec["rollout_id"] == "r1"
