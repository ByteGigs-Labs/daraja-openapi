"""Readers for what Daraja POSTs to you. Daraja callbacks are not signed:
confirm STK results with ``stk_query`` and large C2B payments with
``transaction_status`` before you deliver."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from .formats import parse_timestamp

STK_RESULT_MEANINGS: dict[int, str] = {
    0: "Paid",
    1: "The customer's M-PESA balance was too low",
    1001: "The customer already has a payment in progress",
    1019: "The payment prompt expired",
    1025: "Daraja could not send the prompt",
    1032: "The customer cancelled the payment",
    1037: "The customer's phone could not be reached, or they did not respond",
    2001: "The customer entered the wrong PIN",
    9999: "Daraja could not send the prompt",
}


def describe_stk_result(code: int) -> str:
    return STK_RESULT_MEANINGS.get(code, f"Not paid (Daraja result code {code})")


def _number(value: Any) -> float | None:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


@dataclass(frozen=True)
class StkResult:
    merchant_request_id: str
    checkout_request_id: str
    result_code: int
    result_desc: str
    amount: float | None = None
    receipt: str | None = None
    phone: str | None = None
    paid_at: datetime | None = None
    raw: dict[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @property
    def paid(self) -> bool:
        return self.result_code == 0

    @property
    def meaning(self) -> str:
        return describe_stk_result(self.result_code)


def parse_stk_callback(body: Any) -> StkResult | None:
    """Reads the STK Push callback. Returns None if the body isn't one."""
    callback = body.get("Body", {}).get("stkCallback") if isinstance(body, dict) else None
    if not isinstance(callback, dict) or "CheckoutRequestID" not in callback:
        return None
    raw_code: Any = callback.get("ResultCode")
    try:
        code = int(raw_code)
    except (TypeError, ValueError):
        return None
    items = {
        item.get("Name"): item.get("Value")
        for item in (callback.get("CallbackMetadata") or {}).get("Item", [])
        if isinstance(item, dict) and "Value" in item
    }
    return StkResult(
        merchant_request_id=str(callback.get("MerchantRequestID", "")),
        checkout_request_id=str(callback["CheckoutRequestID"]),
        result_code=code,
        result_desc=str(callback.get("ResultDesc", "")),
        amount=_number(items.get("Amount")),
        receipt=str(items["MpesaReceiptNumber"]) if items.get("MpesaReceiptNumber") else None,
        phone=str(items["PhoneNumber"]) if items.get("PhoneNumber") else None,
        paid_at=parse_timestamp(str(items["TransactionDate"])) if items.get("TransactionDate") else None,
        raw=body,
    )


@dataclass(frozen=True)
class AccountBalance:
    account: str
    currency: str
    available: float
    reserved: float
    uncleared: float
    locked: float


@dataclass(frozen=True)
class AsyncResult:
    """What Daraja POSTs to ResultURL for B2C, B2B, reversal, status and balance."""

    ok: bool
    result_code: int | str
    result_desc: str
    conversation_id: str
    originator_conversation_id: str
    transaction_id: str | None
    params: dict[str, str | float] = field(default_factory=dict)
    raw: dict[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @property
    def account_balances(self) -> list[AccountBalance]:
        return parse_account_balance(self.params.get("AccountBalance"))


def parse_async_result(body: Any) -> AsyncResult | None:
    result = body.get("Result") if isinstance(body, dict) else None
    if not isinstance(result, dict) or not isinstance(result.get("ConversationID"), str):
        return None
    raw_params = (result.get("ResultParameters") or {}).get("ResultParameter", [])
    items = raw_params if isinstance(raw_params, list) else [raw_params]
    params = {
        item["Key"]: item["Value"]
        for item in items
        if isinstance(item, dict) and isinstance(item.get("Key"), str) and "Value" in item
    }
    code = result.get("ResultCode")
    if not isinstance(code, (int, str)):
        return None
    return AsyncResult(
        ok=_number(code) == 0,
        result_code=code,
        result_desc=str(result.get("ResultDesc", "")),
        conversation_id=result["ConversationID"],
        originator_conversation_id=str(result.get("OriginatorConversationID", "")),
        transaction_id=result.get("TransactionID") or None,
        params=params,
        raw=body,
    )


def parse_account_balance(value: Any) -> list[AccountBalance]:
    """Splits ``Name|KES|Available|Reserved|Uncleared|Locked`` groups joined by ``&``."""
    if not isinstance(value, str) or not value:
        return []
    lines = []
    for group in value.split("&"):
        parts = group.split("|")
        if len(parts) < 3:
            continue
        parts += ["0"] * (6 - len(parts))
        lines.append(
            AccountBalance(
                account=parts[0],
                currency=parts[1],
                available=_number(parts[2]) or 0.0,
                reserved=_number(parts[3]) or 0.0,
                uncleared=_number(parts[4]) or 0.0,
                locked=_number(parts[5]) or 0.0,
            )
        )
    return lines


@dataclass(frozen=True)
class C2bPayment:
    receipt: str
    amount: float
    short_code: str
    account_reference: str | None
    paid_at: datetime | None
    payer_msisdn: str | None
    payer_name: str
    raw: dict[str, Any] = field(default_factory=dict, repr=False, compare=False)


def parse_c2b_transaction(body: Any) -> C2bPayment | None:
    """Reads a C2B validation or confirmation callback."""
    if not isinstance(body, dict) or not isinstance(body.get("TransID"), str):
        return None
    amount = _number(body.get("TransAmount"))
    if amount is None:
        return None
    name = " ".join(str(body[k]) for k in ("FirstName", "MiddleName", "LastName") if body.get(k))
    return C2bPayment(
        receipt=body["TransID"],
        amount=amount,
        short_code=str(body.get("BusinessShortCode", "")),
        account_reference=body.get("BillRefNumber") or None,
        paid_at=parse_timestamp(body["TransTime"]) if body.get("TransTime") else None,
        payer_msisdn=body.get("MSISDN") or None,
        payer_name=name,
        raw=body,
    )
