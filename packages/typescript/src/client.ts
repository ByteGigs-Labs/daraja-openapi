import type { components } from "./generated/schema.js";
import { DarajaError, DarajaValidationError } from "./errors.js";
import {
  darajaTimestamp,
  normalizePhone,
  requireCallbackUrl,
  requireLength,
  requireShortCode,
  stkPassword,
} from "./helpers.js";
import { describeStkResult } from "./results.js";

type Schemas = components["schemas"];
export type StkPushRequest = Schemas["StkPushRequest"];
export type StkPushResponse = Schemas["StkPushResponse"];
export type StkPushQueryResponse = Schemas["StkPushQueryResponse"];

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

const REFRESH_MARGIN_MS = 60_000;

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
    this.baseUrl = (options.baseUrl ?? BASE_URLS[options.environment ?? "sandbox"]).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  /** Never print credentials, even by accident. */
  toJSON() {
    return { baseUrl: this.baseUrl, shortCode: this.options.shortCode ?? null };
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

  private credentials(shortCode?: string, passkey?: string) {
    const code = requireShortCode("shortCode", shortCode ?? this.options.shortCode ?? "");
    const key = passkey ?? this.options.passkey;
    if (!key) throw new DarajaValidationError("passkey", "is required (set it on the client or per call)");
    return { shortCode: code, passkey: key };
  }

  private allowsHttpCallbacks() {
    // Only a local mock can call back over http; real Daraja requires https.
    const host = new URL(this.baseUrl).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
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
