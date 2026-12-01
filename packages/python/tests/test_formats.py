from datetime import datetime, timezone

import pytest

from daraja import (
    DarajaError,
    DarajaValidationError,
    normalize_phone,
    parse_account_balance,
    parse_async_result,
    parse_c2b_transaction,
    parse_stk_callback,
    parse_timestamp,
    stk_password,
    timestamp,
)


def test_timestamp_is_kenyan_time_whatever_the_server_zone():
    moment = datetime(2026, 11, 30, 7, 10, tzinfo=timezone.utc)
    assert timestamp(moment) == "20261130101000"
    assert parse_timestamp("20261130101000") == moment
    assert parse_timestamp(20261130101000) == moment
    assert parse_timestamp("20261332101000") is None
    with pytest.raises(ValueError):
        timestamp(datetime(2026, 1, 1))  # naive datetimes are ambiguous


def test_stk_password_matches_the_typescript_sdk():
    password = stk_password(
        "174379", "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919", "20261130101000"
    )
    # Same value the Swift SDK's tests check.
    assert password == (
        "MTc0Mzc5YmZiMjc5ZjlhYTliZGJjZjE1OGU5N2RkNzFhNDY3Y2QyZTBjODkzMDU5"
        "YjEwZjc4ZTZiNzJhZGExZWQyYzkxOTIwMjYxMTMwMTAxMDAw"
    )


@pytest.mark.parametrize("raw", ["0712 345 678", "+254 712 345 678", "712345678", "254712345678", "(0712) 345-678"])
def test_phones_normalise(raw):
    assert normalize_phone(raw) == "254712345678"


@pytest.mark.parametrize("raw", ["0812345678", "12345", "07123456789", "07١٢345678", ""])
def test_bad_phones_are_rejected(raw):
    with pytest.raises(DarajaValidationError):
        normalize_phone(raw)


def test_paid_callback():
    result = parse_stk_callback(
        {
            "Body": {
                "stkCallback": {
                    "MerchantRequestID": "m",
                    "CheckoutRequestID": "ws_CO_1",
                    "ResultCode": 0,
                    "ResultDesc": "ok",
                    "CallbackMetadata": {
                        "Item": [
                            {"Name": "Amount", "Value": 1},
                            {"Name": "MpesaReceiptNumber", "Value": "TKU3XXXXXX"},
                            {"Name": "Balance"},
                            {"Name": "TransactionDate", "Value": 20261130101012},
                            {"Name": "PhoneNumber", "Value": 254708374149},
                        ]
                    },
                }
            }
        }
    )
    assert result and result.paid and result.amount == 1 and result.receipt == "TKU3XXXXXX"
    assert result.phone == "254708374149" and result.paid_at and timestamp(result.paid_at) == "20261130101012"


def test_cancelled_callback_and_junk():
    cancelled = {"Body": {"stkCallback": {"CheckoutRequestID": "c", "ResultCode": 1032, "ResultDesc": "x"}}}
    result = parse_stk_callback(cancelled)
    assert result and not result.paid and result.meaning == "The customer cancelled the payment"
    assert parse_stk_callback({"hello": "world"}) is None
    assert parse_stk_callback("nope") is None
    assert parse_async_result({"Body": {}}) is None
    assert parse_c2b_transaction({"TransID": "X", "TransAmount": "abc"}) is None


def test_async_result_with_one_parameter_and_balances():
    outcome = parse_async_result(
        {
            "Result": {
                "ResultType": 0,
                "ResultCode": "0",
                "ResultDesc": "ok",
                "OriginatorConversationID": "o",
                "ConversationID": "c",
                "TransactionID": "",
                "ResultParameters": {
                    "ResultParameter": {
                        "Key": "AccountBalance",
                        "Value": "Working Account|KES|46713.00|46713.00|0.00|0.00&Charges|KES|-220.00|-220.00|0.00|0.00",
                    }
                },
            }
        }
    )
    assert outcome and outcome.ok and outcome.transaction_id is None
    assert [b.available for b in outcome.account_balances] == [46713.0, -220.0]
    assert parse_account_balance("garbage") == []


def test_error_helpers():
    assert DarajaError("x", status=500, error_code="500.001.1001").is_pending
    assert DarajaError("Invalid API call as no apiproduct match found", status=401).is_product_missing
    assert DarajaError("slow down", status=429).is_rate_limited


def test_base_url_must_be_https_except_locally():
    from daraja import Daraja

    with pytest.raises(DarajaValidationError, match="https"):
        Daraja("k", "s", base_url="http://evil.example")
    with pytest.raises(DarajaValidationError, match="credentials"):
        Daraja("k", "s", base_url="https://user:pw@sandbox.safaricom.co.ke")
    with pytest.raises(DarajaValidationError, match="sandbox"):
        Daraja("k", "s", environment="prod")  # type: ignore[arg-type]
    with Daraja("k", "s", base_url="http://127.0.0.1:4010///") as local:
        assert local.base_url == "http://127.0.0.1:4010"


def test_redirects_are_never_followed():
    from daraja import Daraja

    with Daraja("k", "s") as client:
        assert client._http.follow_redirects is False
