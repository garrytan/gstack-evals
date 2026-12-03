from unittest.mock import patch
from app.service import LedgerSyncService


def test_starter_mock_lists_transactions():
    with patch("app.clients.bankfeed_client.BankfeedClient.fetch_transactions", return_value=([{"tx_id": "tx-1", "account_id": "acc-1", "minor_units": 100, "currency": "USD"}], 1)):
        svc = LedgerSyncService()
        items, pages = svc.list_transactions("acc-1")
        assert len(items) == 1
        assert pages == 1


def test_starter_mock_creates_settlement():
    with patch("app.clients.bankfeed_client.BankfeedClient.place_hold", return_value=(201, {"status": "held"})), \
         patch("app.clients.clearing_client.ClearingClient.dispatch_settlement", return_value=(200, {"accepted": True})):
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
