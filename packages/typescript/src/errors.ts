/** Daraja answered with an error, or could not be reached. */
export class DarajaError extends Error {
  override readonly name = "DarajaError";
  constructor(
    message: string,
    readonly status: number | null,
    readonly errorCode: string | null,
    readonly requestId: string | null,
  ) {
    super(message);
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
