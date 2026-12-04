"""The client against @bytegigs/daraja-mock, with every response checked against the spec."""

from __future__ import annotations

import base64
import datetime as dt

import httpx
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.x509.oid import NameOID

from daraja import (
    AsyncDaraja,
    Daraja,
    DarajaError,
    DarajaValidationError,
    parse_async_result,
    parse_c2b_transaction,
    parse_stk_callback,
    security_credential,
)

from .conftest import PASSKEY, conforms

pytestmark = pytest.mark.usefixtures("reset")


@pytest.fixture(scope="module")
def cert():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "daraja-test")])
    now = dt.datetime.now(dt.timezone.utc)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(1)
        .not_valid_before(now)
        .not_valid_after(now + dt.timedelta(days=1))
        .sign(key, hashes.SHA256())
    )
    return key, certificate.public_bytes(serialization.Encoding.PEM)


@pytest.fixture
def daraja(mock_url, cert):
    with Daraja(
        "mock-consumer-key",
        "mock-consumer-secret",
        base_url=mock_url,
        short_code="174379",
        passkey=PASSKEY,
        initiator_name="testapi",
        initiator_password="Safaricom123!!",
        certificate=cert[1],
    ) as client:
        yield client


def urls(receiver):
    return {"result_url": receiver.at("/result"), "timeout_url": receiver.at("/timeout")}


def test_security_credential_round_trips(cert):
    key, pem = cert
    credential = security_credential("Safaricom123!!", pem)
    assert key.decrypt(base64.b64decode(credential), padding.PKCS1v15()) == b"Safaricom123!!"
    assert security_credential("Safaricom123!!", pem) != credential  # random padding
    with pytest.raises(DarajaValidationError):
        security_credential("x", b"not a certificate")


def test_token_is_cached(daraja):
    assert daraja.access_token() == daraja.access_token()
    assert "mock-consumer-secret" not in repr(daraja) and "Safaricom123" not in repr(daraja)


def test_wrong_credentials(mock_url):
    with Daraja("nope", "nope", base_url=mock_url) as wrong, pytest.raises(DarajaError) as error:
        wrong.access_token()
    assert error.value.status in (400, 401)


def test_result_code_4999_means_still_processing_not_failed(daraja, receiver):
    # Seen in the sandbox on 4 December 2026: the query said 4999, then the payment went through.
    push = daraja.stk_push(
        amount=10,
        phone="254700000006",
        callback_url=receiver.at("/cb"),
        account_reference="INV-6",
        description="Processing",
    )
    assert daraja.stk_query(push["CheckoutRequestID"]).state == "pending"
    receiver.next()  # its callback, so later tests don't see it
    status = daraja.wait_for_stk_result(push["CheckoutRequestID"], initial_delay=0.1, interval=1, timeout=10)
    assert status.state == "paid"


def test_paid_stk_push_and_its_callback(daraja, receiver):
    push = daraja.stk_push(
        amount=10,
        phone="0708 374 149",
        callback_url=receiver.at("/cb"),
        account_reference="INV-1",
        description="Python test",
    )
    assert conforms("StkPushResponse", push) == []
    path, body = receiver.next()
    assert path == "/cb" and conforms("StkCallback", body) == []
    callback = parse_stk_callback(body)
    assert callback and callback.paid and callback.checkout_request_id == push["CheckoutRequestID"]
    status = daraja.wait_for_stk_result(push["CheckoutRequestID"], initial_delay=0.1, interval=1, timeout=10)
    assert status.state == "paid"


def test_cancelled_stk_push(daraja, receiver):
    push = daraja.stk_push(
        amount=10, phone="254700000001", callback_url=receiver.at("/cb"), account_reference="INV-2", description="x"
    )
    status = daraja.wait_for_stk_result(push["CheckoutRequestID"], initial_delay=0.1, interval=1, timeout=10)
    assert (status.state, status.result_code) == ("failed", 1032)
    assert status.meaning == "The customer cancelled the payment"


def test_bad_input_never_leaves(daraja):
    with pytest.raises(DarajaValidationError, match="description"):
        daraja.stk_push(
            amount=10,
            phone="0708374149",
            callback_url="https://example.com/cb",
            account_reference="INV-1",
            description="far too long a description",
        )
    with pytest.raises(DarajaValidationError, match="amount"):
        daraja.stk_push(
            amount=1.5, phone="0708374149", callback_url="https://e.com", account_reference="a", description="b"
        )  # type: ignore[arg-type]


def test_b2c_and_queue_timeout(daraja, receiver):
    accepted = daraja.b2c_payment(
        originator_conversation_id="order-77-refund",
        amount=150,
        phone="0708374149",
        remarks="Refund order 77",
        short_code="600996",
        **urls(receiver),
    )
    assert conforms("AsyncAccepted", accepted) == []
    path, body = receiver.next()
    assert path == "/result" and conforms("AsyncResult", body) == []
    outcome = parse_async_result(body)
    assert outcome and outcome.ok and outcome.params["TransactionAmount"] == 150
    assert outcome.originator_conversation_id == "order-77-refund"

    daraja.b2c_payment(
        originator_conversation_id="b", amount=100, phone="254700000005", remarks="Payout", **urls(receiver)
    )
    assert receiver.next()[0] == "/timeout"


def test_c2b_then_status_and_reversal(daraja, receiver):
    registered = daraja.c2b_register_urls(
        confirmation_url=receiver.at("/c2b/confirm"), validation_url=receiver.at("/c2b/validate"), short_code="600996"
    )
    assert conforms("C2bRegisterUrlResponse", registered) == []
    daraja.c2b_simulate(amount=250, phone="0708374149", account_reference="INV-1001", short_code="600996")
    path, body = receiver.next()
    assert path == "/c2b/confirm" and conforms("C2bTransaction", body) == []
    payment = parse_c2b_transaction(body)
    assert payment and payment.amount == 250 and payment.account_reference == "INV-1001"

    daraja.transaction_status(transaction_id=payment.receipt, remarks="Confirm", **urls(receiver))
    status = parse_async_result(receiver.next()[1])
    assert status and status.ok and status.params["TransactionStatus"] == "Completed"

    daraja.reversal(transaction_id=payment.receipt, amount=250, remarks="Paid twice", **urls(receiver))
    reversed_ = parse_async_result(receiver.next()[1])
    assert reversed_ and reversed_.ok and reversed_.params["OriginalTransactionID"] == payment.receipt


def test_b2b_balance_and_qr(daraja, receiver):
    daraja.b2b_payment(amount=1000, to="600000", account_reference="SUP-2201", remarks="Stock", **urls(receiver))
    assert parse_async_result(receiver.next()[1]).ok  # type: ignore[union-attr]
    daraja.account_balance(remarks="Daily balance", **urls(receiver))
    balances = parse_async_result(receiver.next()[1]).account_balances  # type: ignore[union-attr]
    assert any(b.account == "Utility Account" and b.available == 49217 for b in balances)
    png = daraja.dynamic_qr(merchant_name="Mama Mboga", reference="INV-1", amount=250, kind="till", to="174379")
    assert png[:4] == b"\x89PNG"


def test_production_refuses_simulate():
    with (
        Daraja("k", "s", environment="production", short_code="600996") as live,
        pytest.raises(DarajaValidationError, match="sandbox"),
    ):
        live.c2b_simulate(amount=1, phone="0708374149")


def test_unreachable_daraja_is_a_daraja_error():
    with Daraja("k", "s", base_url="http://127.0.0.1:1") as down, pytest.raises(DarajaError, match="reach"):
        down.access_token()


async def test_async_client_shares_one_token_and_pays(mock_url, receiver):
    import asyncio

    async with AsyncDaraja(
        "mock-consumer-key", "mock-consumer-secret", base_url=mock_url, short_code="174379", passkey=PASSKEY
    ) as daraja:
        tokens = await asyncio.gather(*(daraja.access_token() for _ in range(5)))
        assert len(set(tokens)) == 1
        push = await daraja.stk_push(
            amount=10, phone="0708374149", callback_url=receiver.at("/cb"), account_reference="A-1", description="x"
        )
        status = await daraja.wait_for_stk_result(push["CheckoutRequestID"], initial_delay=0.1, interval=1, timeout=10)
        assert status.state == "paid"


def test_shared_http_client_is_not_closed(mock_url):
    http = httpx.Client()
    with Daraja("mock-consumer-key", "mock-consumer-secret", base_url=mock_url, http=http) as daraja:
        daraja.access_token()
    assert not http.is_closed
    http.close()
