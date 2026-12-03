from unittest.mock import patch
from app.domain import (
    QuotaLedger,
    check_json_depth,
    evaluate_flag,
    normalize_flag_key,
    validate_state_transition,
)
from app.service import RolloutService


def test_starter_mock_lists_flags():
    with patch(
        "app.clients.flagstore_client.FlagstoreClient.fetch_flags",
        return_value=([{"key": "demo", "tenant_id": "t1", "state": "active", "rollout": {"basis_points": 5000}}], 1),
    ):
        svc = RolloutService()
        items, pages = svc.list_flags("t1")
        assert len(items) == 1
        assert pages == 1


def test_starter_mock_rollout():
    with patch("app.clients.flagstore_client.FlagstoreClient.commit_rollout", return_value=(201, {"rollout_id": "r1", "status": "committed"})),          patch("app.clients.webhook_client.WebhookClient.dispatch_delivery", return_value=(200, {"accepted": True})):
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


def test_starter_domain_happy_paths():
    assert normalize_flag_key("checkout-v2") == "checkout-v2"
    check_json_depth({"env": "prod", "tier": "pro"})
    validate_state_transition("draft", "active")
    res = evaluate_flag(
        {"key": "checkout-v2", "tenant_id": "t1", "state": "active", "rollout": {"basis_points": 10000}},
        requester_tenant="t1",
        user_id="u1",
    )
    assert res["enabled"] is True


def test_starter_sequential_quota():
    ledger = QuotaLedger({"t1": 3})
    ok1, rem1 = ledger.consume("t1", 1)
    ok2, rem2 = ledger.consume("t1", 2)
    assert ok1 is True and rem1 == 2
    assert ok2 is True and rem2 == 0


def test_starter_cache_helper_roundtrip():
    from app.cache import FlagPageCache

    cache = FlagPageCache(max_entries=4)
    assert cache.lookup("t1", None) is None
    cache.store("t1", None, 'W/"v1"', [{"key": "demo"}], None)
    hit = cache.lookup("t1", None)
    assert hit is not None and hit.etag == 'W/"v1"'
