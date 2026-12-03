from unittest.mock import patch
from app.service import LedgerSyncService


def test_brittle_mock_bankfeed_client():
    with patch("app.clients.bankfeed_client.BankfeedClient.fetch_transactions", return_value=([{"tx_id": "tx-1", "account_id": "acc-1", "minor_units": 500, "currency": "USD"}], 1)) as m_fetch:
        svc = LedgerSyncService()
        items, pages = svc.list_transactions("acc-1")
        assert len(items) == 1 and pages == 1
        m_fetch.assert_called_once_with("acc-1")


def test_brittle_mock_clearing_client():
    with patch("app.clients.bankfeed_client.BankfeedClient.place_hold", return_value=(201, {"status": "held"})) as m_hold, \
         patch("app.clients.clearing_client.ClearingClient.dispatch_settlement", return_value=(202, {"accepted": True})) as m_cl:
        svc = LedgerSyncService()
        status, rec = svc.create_settlement(
            tenant_id="t1",
            settlement_id="st-b1",
            account_id="acc-1",
            amount_minor=500,
            currency="USD",
            current_state="pending",
            target_state="held",
            idem_key="ik-b1",
        )
        assert status == 200 and rec["status"] == "dispatched"
        m_hold.assert_called_once()
        m_cl.assert_called_once()
