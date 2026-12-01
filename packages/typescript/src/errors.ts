/** Daraja answered with an error, or could not be reached. */
export class DarajaError extends Error {
  override readonly name = "DarajaError";
  constructor(
    message: string,
    readonly status: number | null,
    readonly errorCode: string | null,
    readonly requestId: string | null,
    /** From Daraja's Retry-After header, when it sends one. */
    readonly retryAfterMs: number | null = null,
    /** The start of Daraja's response body, for errors that don't follow its usual shape. */
    readonly responseBody: string | null = null,
  ) {
    super(message);
  }

  /** Daraja's gateway is rate-limiting this app (HTTP 429): wait and retry with backoff. */
  get isRateLimited() {
    return this.status === 429;
  }

  /** Your Daraja app doesn't include this API product (HTTP 401 "no apiproduct match found"). */
  get isProductMissing() {
    return this.status === 401 && /no apiproduct match/i.test(this.message);
  }

  /** True while a customer is still answering an STK prompt (`500.001.1001`). */
  get isPending() {
    return this.errorCode === "500.001.1001";
  }
}

/** The request was rejected before it was sent, because Daraja would reject it too. */
export class DarajaValidationError extends Error {
  override readonly name = "DarajaValidationError";
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(`${field}: ${message}`);
  }
}
