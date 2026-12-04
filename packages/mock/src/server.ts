import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type BusinessContext, handleBusiness } from "./business.js";
import { BoundedMap } from "./bounded-map.js";

/**
 * A local stand-in for the Daraja API: it accepts the same requests, answers
 * like Daraja, and then POSTs the STK Push result to your CallBackURL, which
 * the real sandbox cannot do inside CI.
 *
 * Test phone numbers choose the outcome, like test cards:
 *   254700000001 cancelled by the customer (1032)
 *   254700000002 insufficient balance (1)
 *   254700000003 no response from the phone (1037)
 *   254700000004 wrong PIN (2001)
 *   254700000005 paid, but the callback is never sent (to test reconciliation)
 *   254700000006 paid, but STK Push Query answers ResultCode 4999 ("still under
 *                processing") until then, as the real sandbox does
 *   any other valid number: paid
 */

export const SANDBOX_PASSKEY = "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919";

export interface MockOptions {
  consumerKey?: string;
  consumerSecret?: string;
  /** Passkey used to check STK passwords. Defaults to Daraja's public sandbox passkey. */
  passkey?: string;
  /** How long the "customer" takes to answer, in milliseconds. */
  callbackDelayMs?: number;
  /** Allow http:// callback URLs (real Daraja requires https). Defaults to localhost only. */
  allowHttpCallbacks?: "never" | "localhost" | "always";
  /**
   * Answer HTTP 429 when an STK Push Query for the same payment comes sooner than
   * this after the push or the previous query, as the real sandbox does. 0 turns it off.
   */
  queryMinIntervalMs?: number;
  /** Send C2B validation requests before confirmations, as if Safaricom enabled validation. */
  c2bValidation?: boolean;
  /**
   * If set, initiator APIs accept only this exact SecurityCredential. By default any
   * well-formed base64 value is accepted, since the mock has no private key.
   */
  securityCredential?: string;
  log?: (line: string) => void;
}

interface Outcome {
  resultCode: number;
  resultDesc: string;
  deliverCallback: boolean;
  /** While undecided, answer STK Push Query with ResultCode 4999 instead of the 500.001.1001 error. */
  pendingAs4999?: boolean;
}

const OUTCOMES: Record<string, Outcome> = {
  "254700000001": { resultCode: 1032, resultDesc: "Request cancelled by user", deliverCallback: true },
  "254700000002": {
    resultCode: 1,
    resultDesc: "The balance is insufficient for the transaction.",
    deliverCallback: true,
  },
  "254700000003": { resultCode: 1037, resultDesc: "DS timeout user cannot be reached", deliverCallback: true },
  "254700000004": { resultCode: 2001, resultDesc: "The initiator information is invalid.", deliverCallback: true },
  "254700000005": {
    resultCode: 0,
    resultDesc: "The service request is processed successfully.",
    deliverCallback: false,
  },
  "254700000006": {
    resultCode: 0,
    resultDesc: "The service request is processed successfully.",
    deliverCallback: true,
    pendingAs4999: true,
  },
};

const PAID: Outcome = {
  resultCode: 0,
  resultDesc: "The service request is processed successfully.",
  deliverCallback: true,
};

export interface MockTransaction {
  merchantRequestId: string;
  checkoutRequestId: string;
  shortCode: string;
  phone: string;
  amount: number;
  callbackUrl: string;
  state: "pending" | "done";
  outcome: Outcome;
  receipt: string | null;
  completedAt: string | null;
  callback: { delivered: boolean; status: number | null; error: string | null };
}

const MSISDN = /^254(7|1)\d{8}$/;
const SHORTCODE = /^\d{5,7}$/;
const TIMESTAMP = /^\d{14}$/;
const MAX_BODY = 64 * 1024;

function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}

function darajaError(res: ServerResponse, status: number, errorCode: string, errorMessage: string) {
  json(res, status, { requestId: `${randomBytes(2).readUInt16BE()}-${Date.now()}-1`, errorCode, errorMessage });
}

function safeEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function receiptNumber() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789";
  return Array.from(randomBytes(10), (byte) => alphabet[byte % alphabet.length]).join("");
}

function eatTimestampNumber(date: Date) {
  const eat = new Date(date.getTime() + 3 * 3600_000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return Number(
    `${eat.getUTCFullYear()}${pad(eat.getUTCMonth() + 1)}${pad(eat.getUTCDate())}${pad(eat.getUTCHours())}${pad(eat.getUTCMinutes())}${pad(eat.getUTCSeconds())}`,
  );
}

export function callbackBody(tx: MockTransaction) {
  const stkCallback: Record<string, unknown> = {
    MerchantRequestID: tx.merchantRequestId,
    CheckoutRequestID: tx.checkoutRequestId,
    ResultCode: tx.outcome.resultCode,
    ResultDesc: tx.outcome.resultDesc,
  };
  if (tx.outcome.resultCode === 0) {
    stkCallback.CallbackMetadata = {
      Item: [
        { Name: "Amount", Value: tx.amount },
        { Name: "MpesaReceiptNumber", Value: tx.receipt },
        { Name: "Balance" },
        { Name: "TransactionDate", Value: eatTimestampNumber(new Date(tx.completedAt ?? Date.now())) },
        { Name: "PhoneNumber", Value: Number(tx.phone) },
      ],
    };
  }
  return { Body: { stkCallback } };
}

function callbackAllowed(url: URL, mode: NonNullable<MockOptions["allowHttpCallbacks"]>) {
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  if (mode === "always") return true;
  if (mode === "never") return false;
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export function createMock(options: MockOptions = {}) {
  const consumerKey = options.consumerKey ?? "mock-consumer-key";
  const consumerSecret = options.consumerSecret ?? "mock-consumer-secret";
  const passkey = options.passkey ?? SANDBOX_PASSKEY;
  const delay = options.callbackDelayMs ?? 1500;
  const httpMode = options.allowHttpCallbacks ?? "localhost";
  const log = options.log ?? (() => undefined);
  const queryGap = options.queryMinIntervalMs ?? 0;
  const lastTouched = new BoundedMap<string, number>();

  const tokens = new BoundedMap<string, number>();
  const transactions = new BoundedMap<string, MockTransaction>();
  const timers = new Set<NodeJS.Timeout>();
  const business: BusinessContext = {
    delay,
    log,
    timers,
    receipts: new BoundedMap(),
    c2bUrls: new BoundedMap(1_000),
    c2bValidation: options.c2bValidation ?? false,
    securityCredential: options.securityCredential ?? null,
    urlAllowed: (value) => {
      try {
        return callbackAllowed(new URL(value), httpMode);
      } catch {
        return false;
      }
    },
    receiptNumber,
    json,
    error: darajaError,
    readJson,
  };

  const authorised = (req: IncomingMessage) => {
    const header = req.headers.authorization ?? "";
    if (!header.startsWith("Bearer ")) return false;
    const expires = tokens.get(header.slice(7));
    return expires !== undefined && expires > Date.now();
  };

  const validPassword = (shortCode: string, timestamp: string, password: unknown) =>
    typeof password === "string" &&
    safeEqual(password, Buffer.from(`${shortCode}${passkey}${timestamp}`).toString("base64"));

  const complete = async (tx: MockTransaction) => {
    tx.state = "done";
    tx.completedAt = new Date().toISOString();
    tx.receipt = tx.outcome.resultCode === 0 ? receiptNumber() : null;
    if (tx.receipt) business.receipts.set(tx.receipt, { amount: tx.amount, party: tx.phone, kind: "stk", reversed: false });
    if (!tx.outcome.deliverCallback) {
      log(`callback withheld for ${tx.checkoutRequestId} (test number ${tx.phone})`);
      return;
    }
    try {
      const response = await fetch(tx.callbackUrl, {
        redirect: "manual", // like Daraja: a callback is one POST, never a chain of redirects
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(callbackBody(tx)),
        signal: AbortSignal.timeout(10_000),
      });
      tx.callback = { delivered: response.ok, status: response.status, error: null };
      log(`callback ${tx.checkoutRequestId} -> ${response.status}`);
    } catch (error) {
      tx.callback = { delivered: false, status: null, error: (error as Error).message };
      log(`callback ${tx.checkoutRequestId} failed: ${(error as Error).message}`);
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://mock.local");
    log(`${req.method} ${url.pathname}`);

    if (req.method === "GET" && url.pathname === "/__mock/health") return json(res, 200, { ok: true });
    if (req.method === "GET" && url.pathname === "/__mock/transactions") {
      return json(res, 200, [...transactions.values()]);
    }
    if (req.method === "POST" && url.pathname === "/__mock/reset") {
      transactions.clear();
      tokens.clear();
      business.receipts.clear();
      business.c2bUrls.clear();
      lastTouched.clear();
      return json(res, 200, { ok: true });
    }

    if (req.method === "GET" && url.pathname === "/oauth/v1/generate") {
      if (url.searchParams.get("grant_type") !== "client_credentials") {
        return darajaError(res, 400, "400.008.02", "Invalid grant type passed");
      }
      const header = req.headers.authorization ?? "";
      const expected = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`;
      if (!safeEqual(header, expected)) {
        return darajaError(res, 400, "400.008.01", "Invalid Authentication passed");
      }
      const token = randomBytes(18).toString("base64url");
      tokens.set(token, Date.now() + 3599_000);
      return json(res, 200, { access_token: token, expires_in: "3599" });
    }

    if (req.method === "POST" && url.pathname === "/mpesa/stkpush/v1/processrequest") {
      if (!authorised(req)) return darajaError(res, 401, "404.001.03", "Invalid Access Token");
      const body = await readJson(req);
      if (!body) return darajaError(res, 400, "400.002.02", "Bad Request - Invalid JSON");
      const problem = validateStkPush(body, httpMode);
      if (problem) return darajaError(res, 400, "400.002.02", `Bad Request - Invalid ${problem}`);
      const shortCode = String(body.BusinessShortCode);
      if (!validPassword(shortCode, String(body.Timestamp), body.Password)) {
        return darajaError(res, 400, "400.002.02", "Bad Request - Invalid Password");
      }
      const phone = String(body.PhoneNumber);
      const tx: MockTransaction = {
        merchantRequestId: `${randomBytes(2).readUInt16BE()}-${randomBytes(4).readUInt32BE()}-1`,
        checkoutRequestId: `ws_CO_${String(body.Timestamp)}${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        shortCode,
        phone,
        amount: Number(body.Amount),
        callbackUrl: String(body.CallBackURL),
        state: "pending",
        outcome: OUTCOMES[phone] ?? PAID,
        receipt: null,
        completedAt: null,
        callback: { delivered: false, status: null, error: null },
      };
      transactions.set(tx.checkoutRequestId, tx);
      lastTouched.set(tx.checkoutRequestId, Date.now());
      const timer = setTimeout(() => {
        timers.delete(timer);
        void complete(tx);
      }, delay);
      timers.add(timer);
      return json(res, 200, {
        MerchantRequestID: tx.merchantRequestId,
        CheckoutRequestID: tx.checkoutRequestId,
        ResponseCode: "0",
        ResponseDescription: "Success. Request accepted for processing",
        CustomerMessage: "Success. Request accepted for processing",
      });
    }

    if (req.method === "POST" && url.pathname === "/mpesa/stkpushquery/v1/query") {
      if (!authorised(req)) return darajaError(res, 401, "404.001.03", "Invalid Access Token");
      const body = await readJson(req);
      if (!body) return darajaError(res, 400, "400.002.02", "Bad Request - Invalid JSON");
      const shortCode = String(body.BusinessShortCode ?? "");
      const timestamp = String(body.Timestamp ?? "");
      if (!SHORTCODE.test(shortCode)) return darajaError(res, 400, "400.002.02", "Bad Request - Invalid BusinessShortCode");
      if (!TIMESTAMP.test(timestamp)) return darajaError(res, 400, "400.002.02", "Bad Request - Invalid Timestamp");
      if (!validPassword(shortCode, timestamp, body.Password)) {
        return darajaError(res, 400, "400.002.02", "Bad Request - Invalid Password");
      }
      const tx = transactions.get(String(body.CheckoutRequestID ?? ""));
      if (!tx) return darajaError(res, 400, "400.002.02", "Bad Request - Invalid CheckoutRequestID");
      const previous = lastTouched.get(tx.checkoutRequestId) ?? 0;
      lastTouched.set(tx.checkoutRequestId, Date.now());
      if (queryGap > 0 && Date.now() - previous < queryGap) {
        // The real gateway's 429 body doesn't follow Daraja's error shape, so neither does this.
        res.writeHead(429, { "Content-Type": "text/plain", "Retry-After": String(Math.ceil(queryGap / 1000)) });
        return res.end("Too Many Requests");
      }
      if (tx.state === "pending" && tx.outcome.pendingAs4999) {
        return json(res, 200, {
          ResponseCode: "0",
          ResponseDescription: "The service request has been accepted successsfully",
          MerchantRequestID: tx.merchantRequestId,
          CheckoutRequestID: tx.checkoutRequestId,
          ResultCode: "4999",
          ResultDesc: "The transaction is still under processing",
        });
      }
      if (tx.state === "pending") {
        return darajaError(res, 500, "500.001.1001", "The transaction is being processed");
      }
      return json(res, 200, {
        ResponseCode: "0",
        ResponseDescription: "The service request has been accepted successsfully",
        MerchantRequestID: tx.merchantRequestId,
        CheckoutRequestID: tx.checkoutRequestId,
        ResultCode: String(tx.outcome.resultCode),
        ResultDesc: tx.outcome.resultDesc,
      });
    }

    if (url.pathname.startsWith("/mpesa/") && req.method === "POST") {
      if (!authorised(req)) return darajaError(res, 401, "404.001.03", "Invalid Access Token");
      if (await handleBusiness(business, url.pathname, req, res)) return;
    }

    return darajaError(res, 404, "404.001.01", "Resource not found");
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => darajaError(res, 500, "500.003.1001", "Internal Server Error"));
  });

  return {
    server,
    transactions,
    async listen(port = 0, host = "127.0.0.1") {
      await new Promise<void>((resolve) => server.listen(port, host, resolve));
      const address = server.address();
      const actual = typeof address === "object" && address ? address.port : port;
      return `http://${host}:${actual}`;
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function validateStkPush(body: Record<string, unknown>, httpMode: NonNullable<MockOptions["allowHttpCallbacks"]>) {
  if (!SHORTCODE.test(String(body.BusinessShortCode ?? ""))) return "BusinessShortCode";
  if (!TIMESTAMP.test(String(body.Timestamp ?? ""))) return "Timestamp";
  if (body.TransactionType !== "CustomerPayBillOnline" && body.TransactionType !== "CustomerBuyGoodsOnline") {
    return "TransactionType";
  }
  if (!Number.isInteger(body.Amount) || (body.Amount as number) < 1) return "Amount";
  if (!MSISDN.test(String(body.PartyA ?? ""))) return "PartyA";
  if (!SHORTCODE.test(String(body.PartyB ?? ""))) return "PartyB";
  if (!MSISDN.test(String(body.PhoneNumber ?? ""))) return "PhoneNumber";
  let callback: URL;
  try {
    callback = new URL(String(body.CallBackURL ?? ""));
  } catch {
    return "CallBackURL";
  }
  if (!callbackAllowed(callback, httpMode)) return "CallBackURL";
  const reference = String(body.AccountReference ?? "");
  if (!reference || reference.length > 12) return "AccountReference";
  const description = String(body.TransactionDesc ?? "");
  if (!description || description.length > 13) return "TransactionDesc";
  return null;
}
