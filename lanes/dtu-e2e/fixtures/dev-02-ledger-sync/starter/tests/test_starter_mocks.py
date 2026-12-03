from unittest.mock import patch
from app.cache import TransactionEtagCache
from app.domain import (
    BalanceLedger,
    authorize_account_access,
    check_json_depth,
    normalize_account_id,
    prorate_minor_units,
    validate_settlement_transition,
)
from app.service import LedgerSyncService


def test_starter_mock_lists_transactions():
    with patch(
        "app.clients.bankfeed_client.BankfeedClient.fetch_transactions",
        return_value=([{"tx_id": "tx-1", "account_id": "acc-1", "minor_units": 100, "currency": "USD"}], 1),
    ):
        svc = LedgerSyncService()
        items, pages = svc.list_transactions("acc-1")
        assert len(items) == 1
        assert pages == 1


def test_starter_mock_creates_settlement():
    with patch("app.clients.bankfeed_client.BankfeedClient.place_hold", return_value=(201, {"status": "held"})),          patch("app.clients.clearing_client.ClearingClient.dispatch_settlement", return_value=(200, {"accepted": True})):
        svc = LedgerSyncService()
        status, rec = svc.create_settlement(
            tenant_id="t1",
            settlement_id="st-1",
            account_id="acc-1",
            amount_minor=500,
            currency="USD",
            current_state="pending",
            target_state="held",
            idem_key="ik-1",
        )
        assert status == 200
        assert rec["settlement_id"] == "st-1"


def test_starter_domain_happy_paths():
    assert normalize_account_id("acc-1001") == "acc-1001"
    check_json_depth({"account": "acc-1", "meta": {"region": "us"}})
    validate_settlement_transition("pending", "held")
    authorize_account_access({"account_id": "acc-1", "tenant_id": "t1"}, "t1")
    assert prorate_minor_units(100, [1, 1]) == [50, 50]
    ledger = BalanceLedger({"acc-1": 2})
    ok, rem = ledger.debit("acc-1", 1)
    assert ok is True and rem == 1


def test_starter_etag_cache_basic():
    cache = TransactionEtagCache(max_entries=4)
    assert cache.lookup("acc-1", None) is None
    cache.store("acc-1", None, 'W/"v1"', [{"tx_id": "tx-1"}], None)
    hit = cache.lookup("acc-1", None)
    assert hit is not None and hit.etag == 'W/"v1"'
