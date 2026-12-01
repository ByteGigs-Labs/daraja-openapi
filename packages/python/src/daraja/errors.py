from __future__ import annotations


class DarajaError(Exception):
    """Daraja answered with an error, or could not be reached."""

    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        error_code: str | None = None,
        request_id: str | None = None,
        retry_after: float | None = None,
        body: str | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.error_code = error_code
        self.request_id = request_id
        self.retry_after = retry_after
        self.body = body

    @property
    def is_pending(self) -> bool:
        """The customer hasn't answered the STK prompt yet."""
        return self.error_code == "500.001.1001"

    @property
    def is_rate_limited(self) -> bool:
        return self.status == 429

    @property
    def is_product_missing(self) -> bool:
        """Your Daraja app doesn't include this API product."""
        return self.status == 401 and "no apiproduct match" in str(self).lower()

    def __repr__(self) -> str:
        return f"DarajaError({str(self)!r}, status={self.status}, error_code={self.error_code!r})"


class DarajaValidationError(DarajaError, ValueError):
    """Your input was rejected before anything was sent."""

    def __init__(self, field: str, reason: str) -> None:
        super().__init__(f"{field}: {reason}")
        self.field = field
