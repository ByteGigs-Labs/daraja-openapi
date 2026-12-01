"""Daraja's formats: EAT timestamps, the STK password, Kenyan phone numbers."""

from __future__ import annotations

import base64
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from .errors import DarajaValidationError

EAT = timezone(timedelta(hours=3), "EAT")


def timestamp(when: datetime | None = None) -> str:
    """Kenyan time (EAT, UTC+3), YYYYMMDDHHmmss, whatever the server's time zone."""
    moment = when or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        raise ValueError("timestamp() needs a timezone-aware datetime")
    return moment.astimezone(EAT).strftime("%Y%m%d%H%M%S")


def parse_timestamp(value: str | int | float) -> datetime | None:
    """Reads a Daraja timestamp (EAT) back into an aware datetime."""
    text = str(int(value)) if isinstance(value, (int, float)) else str(value)
    if not re.fullmatch(r"\d{14}", text):
        return None
    try:
        return datetime.strptime(text, "%Y%m%d%H%M%S").replace(tzinfo=EAT)
    except ValueError:
        return None


def stk_password(short_code: str, passkey: str, ts: str) -> str:
    """Base64 of shortcode + passkey + timestamp, as STK Push and STK Query require."""
    return base64.b64encode(f"{short_code}{passkey}{ts}".encode()).decode()


def normalize_phone(value: str) -> str:
    """0712 345 678, +254 712 345 678, 712345678 and 0112345678 all become 2547XXXXXXXX."""
    digits = re.sub(r"[\s\-().]", "", str(value)).removeprefix("+")
    for pattern, cut in ((r"254[71]\d{8}", 3), (r"0[71]\d{8}", 1), (r"[71]\d{8}", 0)):
        if re.fullmatch(pattern, digits, flags=re.ASCII):
            return "254" + digits[cut:]
    raise DarajaValidationError("phone", f'"{value}" is not a Kenyan mobile number')


def short_code(value: str | None, field: str = "short_code") -> str:
    text = str(value or "").strip()
    if not re.fullmatch(r"\d{5,7}", text, flags=re.ASCII):
        raise DarajaValidationError(field, "must be a 5–7 digit paybill or till number")
    return text


def text(value: str | None, field: str, max_length: int, min_length: int = 1) -> str:
    result = str(value or "").strip()
    if len(result) < min_length:
        raise DarajaValidationError(
            field, "is required" if min_length == 1 else f"must be at least {min_length} characters"
        )
    if len(result) > max_length:
        raise DarajaValidationError(field, f"must be at most {max_length} characters (got {len(result)})")
    return result


def amount(value: int, minimum: int = 1) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise DarajaValidationError("amount", f"must be a whole number of shillings, at least {minimum}")
    return value


def url(value: str, field: str, allow_http: bool) -> str:
    parts = urlsplit(str(value))
    if not parts.scheme or not parts.netloc:
        raise DarajaValidationError(field, "must be a full URL")
    if parts.scheme != "https" and not (allow_http and parts.scheme == "http"):
        raise DarajaValidationError(field, "must use https://")
    return str(value)


LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


def base_url(value: str) -> str:
    """Your consumer secret travels to this URL, so it must be https, except for a
    mock on this machine. No credentials, query or fragment."""
    parts = urlsplit(str(value))
    if not parts.scheme or not parts.hostname:
        raise DarajaValidationError("base_url", "must be a full URL")
    if parts.scheme != "https" and not (parts.scheme == "http" and parts.hostname in LOCAL_HOSTS):
        raise DarajaValidationError("base_url", "must use https:// (http is allowed only for localhost)")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise DarajaValidationError("base_url", "must not contain credentials, a query or a fragment")
    return str(value).rstrip("/")
