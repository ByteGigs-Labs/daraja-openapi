import type { components } from "./generated/schema.js";
import { DarajaError, DarajaValidationError } from "./errors.js";
import {
  darajaTimestamp,
  isLocalBaseUrl,
  normalizePhone,
  requireBaseUrl,
  requireCallbackUrl,
  requireLength,
  requireShortCode,
  stkPassword,
} from "./helpers.js";
import { describeStkResult } from "./results.js";
import { securityCredential } from "./credential.js";

type Schemas = components["schemas"];
export type StkPushRequest = Schemas["StkPushRequest"];
export type StkPushResponse = Schemas["StkPushResponse"];
export type StkPushQueryResponse = Schemas["StkPushQueryResponse"];
export type AsyncAccepted = Schemas["AsyncAccepted"];
export type C2bRegisterUrlResponse = Schemas["C2bRegisterUrlResponse"];
export type DynamicQrResponse = Schemas["DynamicQrResponse"];

export const BASE_URLS = {
  sandbox: "https://sandbox.safaricom.co.ke",
  production: "https://api.safaricom.co.ke",
} as const;

export interface DarajaOptions {
  consumerKey: string;
  consumerSecret: string;
  environment?: keyof typeof BASE_URLS;
  /** Overrides `environment`, e.g. the URL of @bytegigs/daraja-mock in tests. */
  baseUrl?: string;
  /** Default paybill or till and its Lipa na M-PESA passkey. Can be overridden per call. */
  shortCode?: string;
  passkey?: string;
  /**
   * For B2C, B2B, reversal, transaction status and account balance: the API
   * initiator and either its password plus Safaricom's certificate, or a
   * `securityCredential` you computed already.
   */
  initiatorName?: string;
  initiatorPassword?: string;
  certificate?: string | Buffer;
  securityCredential?: string;
  /** Milliseconds before a request is abandoned. Default 30 seconds. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface StkPushInput {
  amount: number;
  phone: string;
  callbackUrl: string;
  /** Shown to the customer as the account number. Up to 12 characters. */
  accountReference: string;
  /** Up to 13 characters. */
  description: string;
  /** "paybill" (default) or "till". */
  type?: "paybill" | "till";
  /** The paybill or till that receives the money. Defaults to `shortCode`. Tills use a separate store number. */
  partyB?: string;
  shortCode?: string;
  passkey?: string;
}

export interface StkQueryInput {
  checkoutRequestId: string;
  shortCode?: string;
  passkey?: string;
}

export type StkStatus =
  | { state: "pending" }
  | { state: "paid"; resultCode: 0; resultDesc: string; raw: StkPushQueryResponse }
  | { state: "failed"; resultCode: number; resultDesc: string; meaning: string; raw: StkPushQueryResponse };

/** Where Daraja sends the outcome of an asynchronous request. */
export interface ResultUrls {
  resultUrl: string;
  /** Where M-PESA reports a request that timed out in its queue. */
  timeoutUrl: string;
}

export interface B2cInput extends ResultUrls {
  /** Your unique ID for this payment. Reuse it when retrying, so you never pay twice. */
  originatorConversationId: string;
  amount: number;
  phone: string;
  remarks: string;
  /** Default "BusinessPayment". */
  commandId?: "SalaryPayment" | "BusinessPayment" | "PromotionPayment";
  occasion?: string;
  shortCode?: string;
}

export interface B2bInput extends ResultUrls {
  amount: number;
  /** The paybill or till you are paying. */
  to: string;
  /** "paybill" (default) or "till". */
  type?: "paybill" | "till";
  accountReference: string;
  remarks: string;
  /** The customer on whose behalf you pay, if any. */
  requester?: string;
  shortCode?: string;
}

export interface ReversalInput extends ResultUrls {
  /** The M-PESA receipt of the payment to reverse. */
  transactionId: string;
  amount: number;
  remarks: string;
  occasion?: string;
  shortCode?: string;
}

export type TransactionStatusInput = ResultUrls & {
  remarks: string;
  shortCode?: string;
  occasion?: string;
} & ({ transactionId: string; originatorConversationId?: undefined } | { originatorConversationId: string; transactionId?: undefined });

export interface AccountBalanceInput extends ResultUrls {
  remarks: string;
  shortCode?: string;
  /** "shortcode" (default) or "till". */
  type?: "shortcode" | "till";
}

export interface C2bRegisterInput {
  confirmationUrl: string;
  validationUrl: string;
  /** What M-PESA does if your validation URL doesn't answer in time. Default "Completed". */
  onValidationTimeout?: "Completed" | "Cancelled";
  shortCode?: string;
}

export interface C2bSimulateInput {
  amount: number;
  phone: string;
  /** The account number for a paybill. Leave out for a till. */
  accountReference?: string;
  type?: "paybill" | "till";
  shortCode?: string;
}

export interface DynamicQrInput {
  merchantName: string;
  reference: string;
  amount: number;
  /** What the QR pays: a till, agent, paybill, phone number or business. */
  type: "till" | "agent" | "paybill" | "phone" | "business";
  /** The till, agent, paybill or phone number to pay. */
  to: string;
  /** Pixels. Default 300. */
  size?: number;
}

const QR_CODES = { till: "BG", agent: "WA", paybill: "PB", phone: "SM", business: "SB" } as const;

const REFRESH_MARGIN_MS = 60_000;
/** STK Push Query's ResultCode while M-PESA is still processing a payment (seen in the sandbox, December 2026). */
const STILL_PROCESSING_RESULT = 4999;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retry-After may be seconds or an HTTP date. */
function retryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

/**
 * A small, typed client for Daraja. Request and response types come from the
 * generated OpenAPI schema; this layer adds the parts a spec cannot express:
 * token caching, the STK password, EAT timestamps and phone formats.
 *
 * STK Push is never retried automatically: a retry would send the customer a
 * second payment prompt.
 */
export class Daraja {
  readonly baseUrl: string;
  private readonly options: DarajaOptions;
  private readonly fetchImpl: typeof fetch;
  private token: { value: string; expiresAt: number } | null = null;
  private pendingToken: Promise<string> | null = null;

  constructor(options: DarajaOptions) {
    if (!options?.consumerKey || !options?.consumerSecret) {
      throw new DarajaValidationError("consumerKey", "consumerKey and consumerSecret are required");
    }
    this.options = options;
    const environment = options.environment ?? "sandbox";
    if (!options.baseUrl && !(environment in BASE_URLS)) {
      throw new DarajaValidationError("environment", 'must be "sandbox" or "production"');
    }
    this.baseUrl = requireBaseUrl(options.baseUrl ?? BASE_URLS[environment]);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  /** Never print credentials, even by accident: JSON.stringify, console.log and util.inspect all see this. */
  toJSON() {
    return {
      baseUrl: this.baseUrl,
      shortCode: this.options.shortCode ?? null,
      initiatorName: this.options.initiatorName ?? null,
    };
  }

  [Symbol.for("nodejs.util.inspect.custom")]() {
    return { Daraja: this.toJSON() };
  }

  toString() {
    return `Daraja(${this.baseUrl})`;
  }

  /** A cached access token, refreshed a minute before it expires. Concurrent callers share one request. */
  async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - REFRESH_MARGIN_MS > Date.now()) return this.token.value;
    this.pendingToken ??= this.fetchToken().finally(() => {
      this.pendingToken = null;
    });
    return this.pendingToken;
  }

  private async fetchToken(): Promise<string> {
    const basic = Buffer.from(`${this.options.consumerKey}:${this.options.consumerSecret}`).toString("base64");
    const body = await this.request<Schemas["AccessToken"]>("GET", "/oauth/v1/generate?grant_type=client_credentials", {
      authorization: `Basic ${basic}`,
    });
    const seconds = Number(body.expires_in);
    if (!body.access_token || !Number.isFinite(seconds)) {
      throw new DarajaError("Daraja returned an unreadable access token", 200, null, null);
    }
    this.token = { value: body.access_token, expiresAt: Date.now() + seconds * 1000 };
    return body.access_token;
  }

  /** Sends an M-PESA Express (STK Push) prompt to the customer's phone. */
  async stkPush(input: StkPushInput): Promise<StkPushResponse> {
    const { shortCode, passkey } = this.credentials(input.shortCode, input.passkey);
    if (!Number.isInteger(input.amount) || input.amount < 1) {
      throw new DarajaValidationError("amount", "must be a whole number of shillings, at least 1");
    }
    const phone = normalizePhone(input.phone);
    const timestamp = darajaTimestamp();
    const body: StkPushRequest = {
      BusinessShortCode: shortCode,
      Password: stkPassword(shortCode, passkey, timestamp),
      Timestamp: timestamp,
      TransactionType: input.type === "till" ? "CustomerBuyGoodsOnline" : "CustomerPayBillOnline",
      Amount: input.amount,
      PartyA: phone,
      PartyB: requireShortCode("partyB", input.partyB ?? shortCode),
      PhoneNumber: phone,
      CallBackURL: requireCallbackUrl(input.callbackUrl, this.allowsHttpCallbacks()),
      AccountReference: requireLength("accountReference", input.accountReference, 12),
      TransactionDesc: requireLength("description", input.description, 13),
    };
    return this.request<StkPushResponse>("POST", "/mpesa/stkpush/v1/processrequest", {
      authorization: `Bearer ${await this.accessToken()}`,
      body,
    });
  }

  /** Reads the result of an STK Push. "pending" means the customer has not answered yet. */
  async stkQuery(input: StkQueryInput): Promise<StkStatus> {
    const { shortCode, passkey } = this.credentials(input.shortCode, input.passkey);
    const checkoutRequestId = requireLength("checkoutRequestId", input.checkoutRequestId, 64);
    const timestamp = darajaTimestamp();
    let raw: StkPushQueryResponse;
    try {
      raw = await this.request<StkPushQueryResponse>("POST", "/mpesa/stkpushquery/v1/query", {
        authorization: `Bearer ${await this.accessToken()}`,
        body: {
          BusinessShortCode: shortCode,
          Password: stkPassword(shortCode, passkey, timestamp),
          Timestamp: timestamp,
          CheckoutRequestID: checkoutRequestId,
        },
      });
    } catch (error) {
      if (error instanceof DarajaError && error.isPending) return { state: "pending" };
      throw error;
    }
    const code = Number(raw.ResultCode);
    // 4999: M-PESA is still processing the payment. Not a final answer: keep waiting.
    if (code === STILL_PROCESSING_RESULT) return { state: "pending" };
    if (code === 0) return { state: "paid", resultCode: 0, resultDesc: raw.ResultDesc, raw };
    return { state: "failed", resultCode: code, resultDesc: raw.ResultDesc, meaning: describeStkResult(code), raw };
  }

  /**
   * Polls `stkQuery` until the customer answers or `timeoutMs` passes. Use it to
   * confirm a payment, or to recover one whose callback never arrived.
   */
  async waitForStkResult(
    input: StkQueryInput & { timeoutMs?: number; intervalMs?: number; initialDelayMs?: number },
  ): Promise<StkStatus> {
    const deadline = Date.now() + (input.timeoutMs ?? 90_000);
    const base = Math.max(1000, input.intervalMs ?? 5000);
    let wait = base;
    // Daraja rate-limits a query sent right after the push, so give it a moment first.
    await sleep(Math.min(input.initialDelayMs ?? 3000, Math.max(0, deadline - Date.now())));
    for (;;) {
      let status: StkStatus;
      try {
        status = await this.stkQuery(input);
        wait = base;
      } catch (error) {
        if (!(error instanceof DarajaError && error.isRateLimited)) throw error;
        // Back off: honour Retry-After, otherwise double the wait, up to 30 seconds.
        wait = Math.min(30_000, Math.max(error.retryAfterMs ?? 0, wait * 2));
        status = { state: "pending" };
      }
      if (status.state !== "pending" || Date.now() + wait > deadline) return status;
      await sleep(wait);
    }
  }

  /** Registers where M-PESA sends customer payments made to your shortcode. */
  async c2bRegisterUrls(input: C2bRegisterInput): Promise<C2bRegisterUrlResponse> {
    const shortCode = this.shortCode(input.shortCode);
    return this.post("/mpesa/c2b/v2/registerurl", {
      ShortCode: shortCode,
      ResponseType: input.onValidationTimeout ?? "Completed",
      ConfirmationURL: this.url("confirmationUrl", input.confirmationUrl),
      ValidationURL: this.url("validationUrl", input.validationUrl),
    } satisfies Schemas["C2bRegisterUrlRequest"]);
  }

  /** Sandbox only: makes Daraja send your C2B callbacks as if a customer paid. */
  async c2bSimulate(input: C2bSimulateInput): Promise<C2bRegisterUrlResponse> {
    if (new URL(this.baseUrl).hostname === new URL(BASE_URLS.production).hostname) {
      throw new DarajaValidationError("environment", "C2B simulate works only in the sandbox");
    }
    const body: Schemas["C2bSimulateRequest"] = {
      ShortCode: this.shortCode(input.shortCode),
      CommandID: input.type === "till" ? "CustomerBuyGoodsOnline" : "CustomerPayBillOnline",
      Amount: this.amount(input.amount),
      Msisdn: normalizePhone(input.phone),
    };
    if (input.accountReference) body.BillRefNumber = requireLength("accountReference", input.accountReference, 20);
    return this.post("/mpesa/c2b/v2/simulate", body);
  }

  /**
   * Pays a customer from your B2C shortcode. The outcome arrives at `resultUrl`:
   * read it with `parseAsyncResult`. Not retried automatically.
   */
  async b2cPayment(input: B2cInput): Promise<AsyncAccepted> {
    const body: Schemas["B2cRequest"] = {
      OriginatorConversationID: requireLength("originatorConversationId", input.originatorConversationId, 64),
      InitiatorName: this.initiatorName(),
      SecurityCredential: this.securityCredential(),
      CommandID: input.commandId ?? "BusinessPayment",
      Amount: this.amount(input.amount, 10),
      PartyA: this.shortCode(input.shortCode),
      PartyB: normalizePhone(input.phone),
      Remarks: this.remarks(input.remarks),
      ...this.resultUrls(input),
    };
    if (input.occasion) body.Occassion = requireLength("occasion", input.occasion, 100);
    return this.post("/mpesa/b2c/v3/paymentrequest", body);
  }

  /** Pays another business's paybill or till from your shortcode. */
  async b2bPayment(input: B2bInput): Promise<AsyncAccepted> {
    const body: Schemas["B2bRequest"] = {
      Initiator: this.initiatorName(),
      SecurityCredential: this.securityCredential(),
      CommandID: input.type === "till" ? "BusinessBuyGoods" : "BusinessPayBill",
      SenderIdentifierType: "4",
      RecieverIdentifierType: "4",
      Amount: this.amount(input.amount),
      PartyA: this.shortCode(input.shortCode),
      PartyB: requireShortCode("to", input.to),
      AccountReference: requireLength("accountReference", input.accountReference, 13),
      Remarks: this.remarks(input.remarks),
      ...this.resultUrls(input),
    };
    if (input.requester) body.Requester = normalizePhone(input.requester);
    return this.post("/mpesa/b2b/v1/paymentrequest", body);
  }

  /** Reverses a payment your shortcode received, by its M-PESA receipt. */
  async reversal(input: ReversalInput): Promise<AsyncAccepted> {
    const body: Schemas["ReversalRequest"] = {
      Initiator: this.initiatorName(),
      SecurityCredential: this.securityCredential(),
      CommandID: "TransactionReversal",
      TransactionID: requireLength("transactionId", input.transactionId, 20),
      Amount: this.amount(input.amount),
      ReceiverParty: this.shortCode(input.shortCode),
      RecieverIdentifierType: "11",
      Remarks: this.remarks(input.remarks),
      ResultURL: this.resultUrls(input).ResultURL,
      QueueTimeOutURL: this.resultUrls(input).QueueTimeOutURL,
    };
    if (input.occasion) body.Occasion = requireLength("occasion", input.occasion, 100);
    return this.post("/mpesa/reversal/v1/request", body);
  }

  /** Looks up a transaction by receipt, or a B2C payment by your OriginatorConversationID. */
  async transactionStatus(input: TransactionStatusInput): Promise<AsyncAccepted> {
    const body: Schemas["TransactionStatusRequest"] = {
      Initiator: this.initiatorName(),
      SecurityCredential: this.securityCredential(),
      CommandID: "TransactionStatusQuery",
      PartyA: this.shortCode(input.shortCode),
      IdentifierType: "4",
      Remarks: this.remarks(input.remarks),
      ...this.resultUrls(input),
    };
    if (input.transactionId) body.TransactionID = requireLength("transactionId", input.transactionId, 20);
    else if (input.originatorConversationId) {
      body.OriginatorConversationID = requireLength("originatorConversationId", input.originatorConversationId, 64);
    } else throw new DarajaValidationError("transactionId", "or originatorConversationId is required");
    if (input.occasion) body.Occasion = requireLength("occasion", input.occasion, 100);
    return this.post("/mpesa/transactionstatus/v1/query", body);
  }

  /** Requests your shortcode's balances. Read them with `parseAccountBalance`. */
  async accountBalance(input: AccountBalanceInput): Promise<AsyncAccepted> {
    return this.post("/mpesa/accountbalance/v1/query", {
      Initiator: this.initiatorName(),
      SecurityCredential: this.securityCredential(),
      CommandID: "AccountBalance",
      PartyA: this.shortCode(input.shortCode),
      IdentifierType: input.type === "till" ? "2" : "4",
      Remarks: this.remarks(input.remarks),
      ...this.resultUrls(input),
    } satisfies Schemas["AccountBalanceRequest"]);
  }

  /** Generates a QR code customers scan in the M-PESA app. `QRCode` is a base64 PNG. */
  async dynamicQr(input: DynamicQrInput): Promise<DynamicQrResponse> {
    const code = QR_CODES[input.type];
    if (!code) throw new DarajaValidationError("type", "must be till, agent, paybill, phone or business");
    const size = input.size ?? 300;
    if (!Number.isInteger(size) || size < 100 || size > 2000) {
      throw new DarajaValidationError("size", "must be a whole number of pixels between 100 and 2000");
    }
    return this.post("/mpesa/qrcode/v1/generate", {
      MerchantName: requireLength("merchantName", input.merchantName, 50),
      RefNo: requireLength("reference", input.reference, 20),
      Amount: this.amount(input.amount),
      TrxCode: code,
      CPI: input.type === "phone" ? normalizePhone(input.to) : requireShortCode("to", input.to),
      Size: String(size),
    } satisfies Schemas["DynamicQrRequest"]);
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", path, { authorization: `Bearer ${await this.accessToken()}`, body });
  }

  private shortCode(value?: string) {
    return requireShortCode("shortCode", value ?? this.options.shortCode ?? "");
  }

  private amount(value: number, minimum = 1) {
    if (!Number.isInteger(value) || value < minimum) {
      throw new DarajaValidationError("amount", `must be a whole number of shillings, at least ${minimum}`);
    }
    return value;
  }

  private remarks(value: string) {
    const text = requireLength("remarks", value, 100);
    if (text.length < 2) throw new DarajaValidationError("remarks", "must be at least 2 characters");
    return text;
  }

  private url(field: string, value: string) {
    return requireCallbackUrl(value, this.allowsHttpCallbacks(), field);
  }

  private resultUrls(input: ResultUrls) {
    return { ResultURL: this.url("resultUrl", input.resultUrl), QueueTimeOutURL: this.url("timeoutUrl", input.timeoutUrl) };
  }

  private initiatorName() {
    if (!this.options.initiatorName) throw new DarajaValidationError("initiatorName", "is required for this API");
    return this.options.initiatorName;
  }

  private cachedCredential: string | null = null;

  private securityCredential() {
    if (this.options.securityCredential) return this.options.securityCredential;
    if (!this.options.initiatorPassword || !this.options.certificate) {
      throw new DarajaValidationError(
        "securityCredential",
        "set securityCredential, or initiatorPassword and Safaricom's certificate, on the client",
      );
    }
    this.cachedCredential ??= securityCredential(this.options.initiatorPassword, this.options.certificate);
    return this.cachedCredential;
  }

  private credentials(shortCode?: string, passkey?: string) {
    const code = requireShortCode("shortCode", shortCode ?? this.options.shortCode ?? "");
    const key = passkey ?? this.options.passkey;
    if (!key) throw new DarajaValidationError("passkey", "is required (set it on the client or per call)");
    return { shortCode: code, passkey: key };
  }

  private allowsHttpCallbacks() {
    // Only a local mock can call back over http; real Daraja requires https.
    return isLocalBaseUrl(this.baseUrl);
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    init: { authorization: string; body?: unknown },
  ): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: init.authorization,
          Accept: "application/json",
          ...(init.body ? { "Content-Type": "application/json" } : {}),
        },
        body: init.body ? JSON.stringify(init.body) : undefined,
        // Daraja never redirects. Following one would send the bearer token or
        // Basic credentials to wherever it pointed.
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
    } catch (error) {
      throw new DarajaError(`Could not reach Daraja: ${(error as Error).message}`, null, null, null);
    }
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const error = (parsed ?? {}) as Partial<Schemas["Error"]>;
      if (response.status === 401) this.token = null;
      const fallback =
        response.status === 429
          ? "Daraja is rate-limiting requests (HTTP 429). Wait, then retry with backoff."
          : `Daraja returned HTTP ${response.status}`;
      throw new DarajaError(
        error.errorMessage ?? fallback,
        response.status,
        error.errorCode ?? null,
        error.requestId ?? null,
        retryAfter(response.headers.get("retry-after")),
        text ? text.slice(0, 500) : null,
      );
    }
    if (parsed === null) throw new DarajaError("Daraja returned an empty or non-JSON response", response.status, null, null);
    return parsed as T;
  }
}
