from __future__ import annotations

import asyncio
import base64
import threading
import time
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal
from urllib.parse import urlsplit

import httpx

from . import formats as f
from .callbacks import describe_stk_result
from .credential import security_credential
from .errors import DarajaError, DarajaValidationError

# STK Push Query's ResultCode while M-PESA is still processing a payment
# (seen in the sandbox, December 2026).
STILL_PROCESSING_RESULT = 4999

BASE_URLS = {
    "sandbox": "https://sandbox.safaricom.co.ke",
    "production": "https://api.safaricom.co.ke",
}
_REFRESH_MARGIN = 60.0
_QR_CODES = {"till": "BG", "agent": "WA", "paybill": "PB", "phone": "SM", "business": "SB"}

Json = dict[str, Any]


@dataclass(frozen=True)
class StkStatus:
    state: Literal["pending", "paid", "failed"]
    result_code: int | None = None
    result_desc: str = ""

    @property
    def meaning(self) -> str:
        return "Waiting for the customer" if self.result_code is None else describe_stk_result(self.result_code)


@dataclass(frozen=True)
class _Call:
    path: str
    body: Json


def _error(response: httpx.Response) -> DarajaError:
    text = response.text
    try:
        data = response.json()
    except ValueError:
        data = {}
    if not isinstance(data, dict):
        data = {}
    retry = response.headers.get("retry-after")
    message = data.get("errorMessage") or data.get("ResultDesc") or f"Daraja returned HTTP {response.status_code}"
    return DarajaError(
        str(message),
        status=response.status_code,
        error_code=data.get("errorCode"),
        request_id=data.get("requestId"),
        retry_after=float(retry) if retry and retry.replace(".", "", 1).isdigit() else None,
        body=text[:2000],
    )


class _Base:
    """Validation and request bodies shared by the sync and async clients.
    Nothing here touches the network, and payouts and STK Push are never
    retried automatically: a retry could charge or pay a customer twice."""

    def __init__(
        self,
        consumer_key: str,
        consumer_secret: str,
        *,
        environment: Literal["sandbox", "production"] = "sandbox",
        base_url: str | None = None,
        short_code: str | None = None,
        passkey: str | None = None,
        initiator_name: str | None = None,
        initiator_password: str | None = None,
        certificate: str | bytes | None = None,
        security_credential: str | None = None,
        timeout: float = 30.0,
    ) -> None:
        if not consumer_key or not consumer_secret:
            raise DarajaValidationError("consumer_key", "and consumer_secret are required")
        if base_url is None and environment not in BASE_URLS:
            raise DarajaValidationError("environment", 'must be "sandbox" or "production"')
        self.base_url = f.base_url(base_url or BASE_URLS[environment])
        self.short_code = short_code
        self.initiator_name = initiator_name
        self._passkey = passkey
        self._basic = base64.b64encode(f"{consumer_key}:{consumer_secret}".encode()).decode()
        self._initiator_password = initiator_password
        self._certificate = certificate
        self._credential = security_credential
        self._timeout = timeout
        self._token: tuple[str, float] | None = None

    def __repr__(self) -> str:  # never print secrets
        return f"{type(self).__name__}(base_url={self.base_url!r}, short_code={self.short_code!r})"

    # --- helpers -------------------------------------------------------------

    @property
    def _allow_http(self) -> bool:
        return urlsplit(self.base_url).hostname in f.LOCAL_HOSTS

    def _cached_token(self) -> str | None:
        if self._token and self._token[1] - time.monotonic() > _REFRESH_MARGIN:
            return self._token[0]
        return None

    def _store_token(self, response: httpx.Response) -> str:
        if response.status_code != 200:
            raise _error(response)
        data = response.json()
        token, lifetime = data.get("access_token"), float(data.get("expires_in", 0) or 0)
        if not token:
            raise DarajaError("Daraja returned no access token", status=200)
        self._token = (token, time.monotonic() + lifetime)
        return str(token)

    def _code(self, value: str | None) -> str:
        return f.short_code(value or self.short_code)

    def _credentials(self, short_code: str | None, passkey: str | None) -> tuple[str, str]:
        key = passkey or self._passkey
        if not key:
            raise DarajaValidationError("passkey", "is required (set it on the client or per call)")
        return self._code(short_code), key

    def _initiator(self) -> tuple[str, str]:
        if not self.initiator_name:
            raise DarajaValidationError("initiator_name", "is required for this API")
        if not self._credential:
            if not (self._initiator_password and self._certificate):
                raise DarajaValidationError(
                    "security_credential",
                    "set security_credential, or initiator_password and Safaricom's certificate",
                )
            self._credential = security_credential(self._initiator_password, self._certificate)
        return self.initiator_name, self._credential

    def _urls(self, result_url: str, timeout_url: str) -> Json:
        return {
            "ResultURL": f.url(result_url, "result_url", self._allow_http),
            "QueueTimeOutURL": f.url(timeout_url, "timeout_url", self._allow_http),
        }

    @staticmethod
    def _remarks(value: str) -> str:
        return f.text(value, "remarks", 100, min_length=2)

    @staticmethod
    def _stk_status(response: httpx.Response) -> StkStatus:
        if response.status_code != 200:
            error = _error(response)
            if error.is_pending:
                return StkStatus("pending")
            raise error
        data = response.json()
        code = int(data.get("ResultCode", -1))
        if code == STILL_PROCESSING_RESULT:
            # M-PESA is still processing the payment: not a final answer, keep waiting.
            return StkStatus("pending")
        return StkStatus("paid" if code == 0 else "failed", code, str(data.get("ResultDesc", "")))

    # --- request bodies --------------------------------------------------------

    def _stk_push(
        self,
        amount: int,
        phone: str,
        callback_url: str,
        account_reference: str,
        description: str,
        transaction_type: Literal["paybill", "till"],
        party_b: str | None,
        short_code: str | None,
        passkey: str | None,
    ) -> _Call:
        code, key = self._credentials(short_code, passkey)
        msisdn = f.normalize_phone(phone)
        ts = f.timestamp()
        return _Call(
            "/mpesa/stkpush/v1/processrequest",
            {
                "BusinessShortCode": code,
                "Password": f.stk_password(code, key, ts),
                "Timestamp": ts,
                "TransactionType": "CustomerBuyGoodsOnline" if transaction_type == "till" else "CustomerPayBillOnline",
                "Amount": f.amount(amount),
                "PartyA": msisdn,
                "PartyB": f.short_code(party_b or code, "party_b"),
                "PhoneNumber": msisdn,
                "CallBackURL": f.url(callback_url, "callback_url", self._allow_http),
                "AccountReference": f.text(account_reference, "account_reference", 12),
                "TransactionDesc": f.text(description, "description", 13),
            },
        )

    def _stk_query(self, checkout_request_id: str, short_code: str | None, passkey: str | None) -> _Call:
        code, key = self._credentials(short_code, passkey)
        ts = f.timestamp()
        return _Call(
            "/mpesa/stkpushquery/v1/query",
            {
                "BusinessShortCode": code,
                "Password": f.stk_password(code, key, ts),
                "Timestamp": ts,
                "CheckoutRequestID": f.text(checkout_request_id, "checkout_request_id", 64),
            },
        )

    def _c2b_register(
        self, confirmation_url: str, validation_url: str, on_timeout: str, short_code: str | None
    ) -> _Call:
        if on_timeout not in ("Completed", "Cancelled"):
            raise DarajaValidationError("on_validation_timeout", 'must be "Completed" or "Cancelled"')
        return _Call(
            "/mpesa/c2b/v2/registerurl",
            {
                "ShortCode": self._code(short_code),
                "ResponseType": on_timeout,
                "ConfirmationURL": f.url(confirmation_url, "confirmation_url", self._allow_http),
                "ValidationURL": f.url(validation_url, "validation_url", self._allow_http),
            },
        )

    def _c2b_simulate(
        self, amount: int, phone: str, account_reference: str | None, kind: str, short_code: str | None
    ) -> _Call:
        if urlsplit(self.base_url).hostname == urlsplit(BASE_URLS["production"]).hostname:
            raise DarajaValidationError("environment", "C2B simulate works only in the sandbox")
        body: Json = {
            "ShortCode": self._code(short_code),
            "CommandID": "CustomerBuyGoodsOnline" if kind == "till" else "CustomerPayBillOnline",
            "Amount": f.amount(amount),
            "Msisdn": f.normalize_phone(phone),
        }
        if account_reference:
            body["BillRefNumber"] = f.text(account_reference, "account_reference", 20)
        return _Call("/mpesa/c2b/v2/simulate", body)

    def _b2c(
        self,
        originator_conversation_id: str,
        amount: int,
        phone: str,
        remarks: str,
        result_url: str,
        timeout_url: str,
        command_id: str,
        occasion: str | None,
        short_code: str | None,
    ) -> _Call:
        if command_id not in ("SalaryPayment", "BusinessPayment", "PromotionPayment"):
            raise DarajaValidationError("command_id", "must be SalaryPayment, BusinessPayment or PromotionPayment")
        name, credential = self._initiator()
        body: Json = {
            "OriginatorConversationID": f.text(originator_conversation_id, "originator_conversation_id", 64),
            "InitiatorName": name,
            "SecurityCredential": credential,
            "CommandID": command_id,
            "Amount": f.amount(amount, 10),
            "PartyA": self._code(short_code),
            "PartyB": f.normalize_phone(phone),
            "Remarks": self._remarks(remarks),
            **self._urls(result_url, timeout_url),
        }
        if occasion:
            body["Occassion"] = f.text(occasion, "occasion", 100)
        return _Call("/mpesa/b2c/v3/paymentrequest", body)

    def _b2b(
        self,
        amount: int,
        to: str,
        account_reference: str,
        remarks: str,
        result_url: str,
        timeout_url: str,
        kind: str,
        requester: str | None,
        short_code: str | None,
    ) -> _Call:
        name, credential = self._initiator()
        body: Json = {
            "Initiator": name,
            "SecurityCredential": credential,
            "CommandID": "BusinessBuyGoods" if kind == "till" else "BusinessPayBill",
            "SenderIdentifierType": "4",
            "RecieverIdentifierType": "4",
            "Amount": f.amount(amount),
            "PartyA": self._code(short_code),
            "PartyB": f.short_code(to, "to"),
            "AccountReference": f.text(account_reference, "account_reference", 13),
            "Remarks": self._remarks(remarks),
            **self._urls(result_url, timeout_url),
        }
        if requester:
            body["Requester"] = f.normalize_phone(requester)
        return _Call("/mpesa/b2b/v1/paymentrequest", body)

    def _reversal(
        self, transaction_id: str, amount: int, remarks: str, result_url: str, timeout_url: str, short_code: str | None
    ) -> _Call:
        name, credential = self._initiator()
        return _Call(
            "/mpesa/reversal/v1/request",
            {
                "Initiator": name,
                "SecurityCredential": credential,
                "CommandID": "TransactionReversal",
                "TransactionID": f.text(transaction_id, "transaction_id", 20),
                "Amount": f.amount(amount),
                "ReceiverParty": self._code(short_code),
                "RecieverIdentifierType": "11",
                "Remarks": self._remarks(remarks),
                **self._urls(result_url, timeout_url),
            },
        )

    def _status(
        self,
        transaction_id: str | None,
        originator_conversation_id: str | None,
        remarks: str,
        result_url: str,
        timeout_url: str,
        short_code: str | None,
    ) -> _Call:
        name, credential = self._initiator()
        body: Json = {
            "Initiator": name,
            "SecurityCredential": credential,
            "CommandID": "TransactionStatusQuery",
            "PartyA": self._code(short_code),
            "IdentifierType": "4",
            "Remarks": self._remarks(remarks),
            **self._urls(result_url, timeout_url),
        }
        if transaction_id:
            body["TransactionID"] = f.text(transaction_id, "transaction_id", 20)
        elif originator_conversation_id:
            body["OriginatorConversationID"] = f.text(originator_conversation_id, "originator_conversation_id", 64)
        else:
            raise DarajaValidationError("transaction_id", "or originator_conversation_id is required")
        return _Call("/mpesa/transactionstatus/v1/query", body)

    def _balance(self, remarks: str, result_url: str, timeout_url: str, kind: str, short_code: str | None) -> _Call:
        name, credential = self._initiator()
        return _Call(
            "/mpesa/accountbalance/v1/query",
            {
                "Initiator": name,
                "SecurityCredential": credential,
                "CommandID": "AccountBalance",
                "PartyA": self._code(short_code),
                "IdentifierType": "2" if kind == "till" else "4",
                "Remarks": self._remarks(remarks),
                **self._urls(result_url, timeout_url),
            },
        )

    def _qr(self, merchant_name: str, reference: str, amount: int, kind: str, to: str, size: int) -> _Call:
        code = _QR_CODES.get(kind)
        if code is None:
            raise DarajaValidationError("kind", "must be till, agent, paybill, phone or business")
        if isinstance(size, bool) or not isinstance(size, int) or not 100 <= size <= 2000:
            raise DarajaValidationError("size", "must be a whole number of pixels between 100 and 2000")
        return _Call(
            "/mpesa/qrcode/v1/generate",
            {
                "MerchantName": f.text(merchant_name, "merchant_name", 50),
                "RefNo": f.text(reference, "reference", 20),
                "Amount": f.amount(amount),
                "TrxCode": code,
                "CPI": f.normalize_phone(to) if kind == "phone" else f.short_code(to, "to"),
                "Size": str(size),
            },
        )


def _json(response: httpx.Response) -> Json:
    if response.status_code != 200:
        raise _error(response)
    data = response.json()
    if not isinstance(data, dict):
        raise DarajaError("Daraja returned an unexpected body", status=response.status_code, body=response.text[:2000])
    return data


class Daraja(_Base):
    """Synchronous client, for Django, Flask and scripts. Thread-safe."""

    def __init__(self, *args: Any, http: httpx.Client | None = None, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._http = http or httpx.Client(timeout=self._timeout)
        self._owns_http = http is None
        self._lock = threading.Lock()

    def __enter__(self) -> Daraja:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self) -> None:
        if self._owns_http:
            self._http.close()

    def access_token(self) -> str:
        """A cached token, refreshed a minute before it expires."""
        token = self._cached_token()
        if token:
            return token
        with self._lock:
            token = self._cached_token()
            if token:
                return token
            response = self._send(
                "GET",
                "/oauth/v1/generate",
                params={"grant_type": "client_credentials"},
                headers={"Authorization": f"Basic {self._basic}"},
            )
            return self._store_token(response)

    def _send(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        try:
            return self._http.request(method, self.base_url + path, follow_redirects=False, **kwargs)
        except httpx.HTTPError as error:
            raise DarajaError(f"Could not reach Daraja: {error}") from error

    def _post(self, call: _Call) -> httpx.Response:
        response = self._send("POST", call.path, json=call.body, headers=self._auth())
        if response.status_code == 401:
            self._token = None
        return response

    def _auth(self) -> Mapping[str, str]:
        return {"Authorization": f"Bearer {self.access_token()}"}

    def stk_push(
        self,
        *,
        amount: int,
        phone: str,
        callback_url: str,
        account_reference: str,
        description: str,
        transaction_type: Literal["paybill", "till"] = "paybill",
        party_b: str | None = None,
        short_code: str | None = None,
        passkey: str | None = None,
    ) -> Json:
        """Sends the M-PESA PIN prompt to the customer's phone. Never retried automatically."""
        call = self._stk_push(
            amount, phone, callback_url, account_reference, description, transaction_type, party_b, short_code, passkey
        )
        return _json(self._post(call))

    def stk_query(
        self, checkout_request_id: str, *, short_code: str | None = None, passkey: str | None = None
    ) -> StkStatus:
        return self._stk_status(self._post(self._stk_query(checkout_request_id, short_code, passkey)))

    def wait_for_stk_result(
        self,
        checkout_request_id: str,
        *,
        timeout: float = 90,
        interval: float = 5,
        initial_delay: float = 3,
        short_code: str | None = None,
        passkey: str | None = None,
    ) -> StkStatus:
        """Polls until the customer answers or ``timeout`` seconds pass, backing off on HTTP 429."""
        deadline = time.monotonic() + timeout
        base = wait = max(1.0, interval)
        time.sleep(max(0.0, min(initial_delay, deadline - time.monotonic())))
        while True:
            try:
                status = self.stk_query(checkout_request_id, short_code=short_code, passkey=passkey)
                wait = base
            except DarajaError as error:
                if not error.is_rate_limited:
                    raise
                wait = min(30.0, max(error.retry_after or 0.0, wait * 2))
                status = StkStatus("pending")
            if status.state != "pending" or time.monotonic() + wait > deadline:
                return status
            time.sleep(wait)

    def c2b_register_urls(
        self,
        *,
        confirmation_url: str,
        validation_url: str,
        on_validation_timeout: Literal["Completed", "Cancelled"] = "Completed",
        short_code: str | None = None,
    ) -> Json:
        return _json(
            self._post(self._c2b_register(confirmation_url, validation_url, on_validation_timeout, short_code))
        )

    def c2b_simulate(
        self,
        *,
        amount: int,
        phone: str,
        account_reference: str | None = None,
        kind: Literal["paybill", "till"] = "paybill",
        short_code: str | None = None,
    ) -> Json:
        """Sandbox only: makes Daraja send your C2B callbacks as if a customer paid."""
        return _json(self._post(self._c2b_simulate(amount, phone, account_reference, kind, short_code)))

    def b2c_payment(
        self,
        *,
        originator_conversation_id: str,
        amount: int,
        phone: str,
        remarks: str,
        result_url: str,
        timeout_url: str,
        command_id: Literal["SalaryPayment", "BusinessPayment", "PromotionPayment"] = "BusinessPayment",
        occasion: str | None = None,
        short_code: str | None = None,
    ) -> Json:
        """Pays a customer. Reuse originator_conversation_id on retries so you never pay twice."""
        call = self._b2c(
            originator_conversation_id,
            amount,
            phone,
            remarks,
            result_url,
            timeout_url,
            command_id,
            occasion,
            short_code,
        )
        return _json(self._post(call))

    def b2b_payment(
        self,
        *,
        amount: int,
        to: str,
        account_reference: str,
        remarks: str,
        result_url: str,
        timeout_url: str,
        kind: Literal["paybill", "till"] = "paybill",
        requester: str | None = None,
        short_code: str | None = None,
    ) -> Json:
        call = self._b2b(amount, to, account_reference, remarks, result_url, timeout_url, kind, requester, short_code)
        return _json(self._post(call))

    def reversal(
        self,
        *,
        transaction_id: str,
        amount: int,
        remarks: str,
        result_url: str,
        timeout_url: str,
        short_code: str | None = None,
    ) -> Json:
        return _json(self._post(self._reversal(transaction_id, amount, remarks, result_url, timeout_url, short_code)))

    def transaction_status(
        self,
        *,
        remarks: str,
        result_url: str,
        timeout_url: str,
        transaction_id: str | None = None,
        originator_conversation_id: str | None = None,
        short_code: str | None = None,
    ) -> Json:
        call = self._status(transaction_id, originator_conversation_id, remarks, result_url, timeout_url, short_code)
        return _json(self._post(call))

    def account_balance(
        self,
        *,
        remarks: str,
        result_url: str,
        timeout_url: str,
        kind: Literal["shortcode", "till"] = "shortcode",
        short_code: str | None = None,
    ) -> Json:
        return _json(self._post(self._balance(remarks, result_url, timeout_url, kind, short_code)))

    def dynamic_qr(
        self,
        *,
        merchant_name: str,
        reference: str,
        amount: int,
        kind: Literal["till", "agent", "paybill", "phone", "business"],
        to: str,
        size: int = 300,
    ) -> bytes:
        """Returns the QR code as PNG bytes."""
        data = _json(self._post(self._qr(merchant_name, reference, amount, kind, to, size)))
        try:
            return base64.b64decode(data["QRCode"], validate=True)
        except (KeyError, ValueError) as error:
            raise DarajaError("Daraja returned an unreadable QR code", status=200) from error


class AsyncDaraja(_Base):
    """Asynchronous client, for FastAPI and other asyncio apps."""

    def __init__(self, *args: Any, http: httpx.AsyncClient | None = None, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._http = http or httpx.AsyncClient(timeout=self._timeout)
        self._owns_http = http is None
        self._lock = asyncio.Lock()

    async def __aenter__(self) -> AsyncDaraja:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        if self._owns_http:
            await self._http.aclose()

    async def access_token(self) -> str:
        token = self._cached_token()
        if token:
            return token
        async with self._lock:  # concurrent callers share one token request
            token = self._cached_token()
            if token:
                return token
            response = await self._send(
                "GET",
                "/oauth/v1/generate",
                params={"grant_type": "client_credentials"},
                headers={"Authorization": f"Basic {self._basic}"},
            )
            return self._store_token(response)

    async def _send(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        try:
            return await self._http.request(method, self.base_url + path, follow_redirects=False, **kwargs)
        except httpx.HTTPError as error:
            raise DarajaError(f"Could not reach Daraja: {error}") from error

    async def _post(self, call: _Call) -> httpx.Response:
        token = await self.access_token()
        response = await self._send("POST", call.path, json=call.body, headers={"Authorization": f"Bearer {token}"})
        if response.status_code == 401:
            self._token = None
        return response

    async def stk_push(
        self,
        *,
        amount: int,
        phone: str,
        callback_url: str,
        account_reference: str,
        description: str,
        transaction_type: Literal["paybill", "till"] = "paybill",
        party_b: str | None = None,
        short_code: str | None = None,
        passkey: str | None = None,
    ) -> Json:
        call = self._stk_push(
            amount, phone, callback_url, account_reference, description, transaction_type, party_b, short_code, passkey
        )
        return _json(await self._post(call))

    async def stk_query(
        self, checkout_request_id: str, *, short_code: str | None = None, passkey: str | None = None
    ) -> StkStatus:
        return self._stk_status(await self._post(self._stk_query(checkout_request_id, short_code, passkey)))

    async def wait_for_stk_result(
        self,
        checkout_request_id: str,
        *,
        timeout: float = 90,
        interval: float = 5,
        initial_delay: float = 3,
        short_code: str | None = None,
        passkey: str | None = None,
    ) -> StkStatus:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        base = wait = max(1.0, interval)
        await asyncio.sleep(max(0.0, min(initial_delay, deadline - loop.time())))
        while True:
            try:
                status = await self.stk_query(checkout_request_id, short_code=short_code, passkey=passkey)
                wait = base
            except DarajaError as error:
                if not error.is_rate_limited:
                    raise
                wait = min(30.0, max(error.retry_after or 0.0, wait * 2))
                status = StkStatus("pending")
            if status.state != "pending" or loop.time() + wait > deadline:
                return status
            await asyncio.sleep(wait)

    async def c2b_register_urls(
        self,
        *,
        confirmation_url: str,
        validation_url: str,
        on_validation_timeout: Literal["Completed", "Cancelled"] = "Completed",
        short_code: str | None = None,
    ) -> Json:
        call = self._c2b_register(confirmation_url, validation_url, on_validation_timeout, short_code)
        return _json(await self._post(call))

    async def c2b_simulate(
        self,
        *,
        amount: int,
        phone: str,
        account_reference: str | None = None,
        kind: Literal["paybill", "till"] = "paybill",
        short_code: str | None = None,
    ) -> Json:
        return _json(await self._post(self._c2b_simulate(amount, phone, account_reference, kind, short_code)))

    async def b2c_payment(
        self,
        *,
        originator_conversation_id: str,
        amount: int,
        phone: str,
        remarks: str,
        result_url: str,
        timeout_url: str,
        command_id: Literal["SalaryPayment", "BusinessPayment", "PromotionPayment"] = "BusinessPayment",
        occasion: str | None = None,
        short_code: str | None = None,
    ) -> Json:
        call = self._b2c(
            originator_conversation_id,
            amount,
            phone,
            remarks,
            result_url,
            timeout_url,
            command_id,
            occasion,
            short_code,
        )
        return _json(await self._post(call))

    async def b2b_payment(
        self,
        *,
        amount: int,
        to: str,
        account_reference: str,
        remarks: str,
        result_url: str,
        timeout_url: str,
        kind: Literal["paybill", "till"] = "paybill",
        requester: str | None = None,
        short_code: str | None = None,
    ) -> Json:
        call = self._b2b(amount, to, account_reference, remarks, result_url, timeout_url, kind, requester, short_code)
        return _json(await self._post(call))

    async def reversal(
        self,
        *,
        transaction_id: str,
        amount: int,
        remarks: str,
        result_url: str,
        timeout_url: str,
        short_code: str | None = None,
    ) -> Json:
        call = self._reversal(transaction_id, amount, remarks, result_url, timeout_url, short_code)
        return _json(await self._post(call))

    async def transaction_status(
        self,
        *,
        remarks: str,
        result_url: str,
        timeout_url: str,
        transaction_id: str | None = None,
        originator_conversation_id: str | None = None,
        short_code: str | None = None,
    ) -> Json:
        call = self._status(transaction_id, originator_conversation_id, remarks, result_url, timeout_url, short_code)
        return _json(await self._post(call))

    async def account_balance(
        self,
        *,
        remarks: str,
        result_url: str,
        timeout_url: str,
        kind: Literal["shortcode", "till"] = "shortcode",
        short_code: str | None = None,
    ) -> Json:
        return _json(await self._post(self._balance(remarks, result_url, timeout_url, kind, short_code)))

    async def dynamic_qr(
        self,
        *,
        merchant_name: str,
        reference: str,
        amount: int,
        kind: Literal["till", "agent", "paybill", "phone", "business"],
        to: str,
        size: int = 300,
    ) -> bytes:
        data = _json(await self._post(self._qr(merchant_name, reference, amount, kind, to, size)))
        try:
            return base64.b64decode(data["QRCode"], validate=True)
        except (KeyError, ValueError) as error:
            raise DarajaError("Daraja returned an unreadable QR code", status=200) from error
