import type { components } from "./generated/schema.js";

type KeyValue = components["schemas"]["KeyValue"];
export type RawAsyncResult = components["schemas"]["AsyncResult"];
export type RawC2bTransaction = components["schemas"]["C2bTransaction"];

export interface AsyncResult {
  ok: boolean;
  resultCode: number | string;
  resultDesc: string;
  conversationId: string;
  originatorConversationId: string;
  transactionId: string | null;
  /** `ResultParameters` flattened into an object, e.g. `params.TransactionAmount`. */
  params: Record<string, string | number>;
  raw: RawAsyncResult;
}

const list = (value: KeyValue | KeyValue[] | undefined): KeyValue[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

/**
 * Reads the result Daraja POSTs to `ResultURL` for B2C, B2B, reversal, transaction
 * status and account balance requests. Returns null for anything else.
 * Callbacks are not signed: match the result to a request you made.
 */
export function parseAsyncResult(body: unknown): AsyncResult | null {
  const result = (body as RawAsyncResult | null)?.Result;
  if (!result || typeof result !== "object" || typeof result.ConversationID !== "string") return null;
  // A null-prototype object: callbacks are unsigned, and a forged "__proto__" or
  // "constructor" key must not reach Object.prototype.
  const params: Record<string, string | number> = Object.create(null);
  for (const item of list(result.ResultParameters?.ResultParameter)) {
    if (typeof item?.Key === "string" && item.Value !== undefined) params[item.Key] = item.Value;
  }
  const code = result.ResultCode;
  return {
    ok: Number(code) === 0,
    resultCode: code,
    resultDesc: String(result.ResultDesc ?? ""),
    conversationId: result.ConversationID,
    originatorConversationId: String(result.OriginatorConversationID ?? ""),
    transactionId: result.TransactionID || null,
    params,
    raw: body as RawAsyncResult,
  };
}

export interface AccountBalanceLine {
  account: string;
  currency: string;
  available: number;
  reserved: number;
  uncleared: number;
  locked: number;
}

/**
 * Splits the `AccountBalance` result parameter, which Daraja sends as
 * `Name|KES|Available|Reserved|Uncleared|Locked` groups joined by `&`.
 */
export function parseAccountBalance(value: string | number | undefined): AccountBalanceLine[] {
  if (typeof value !== "string" || !value) return [];
  return value
    .split("&")
    .map((group) => group.split("|"))
    .filter((parts) => parts.length >= 3)
    .map(([account = "", currency = "", available = "0", reserved = "0", uncleared = "0", locked = "0"]) => ({
      account,
      currency,
      available: Number(available) || 0,
      reserved: Number(reserved) || 0,
      uncleared: Number(uncleared) || 0,
      locked: Number(locked) || 0,
    }));
}

export interface C2bPayment {
  receipt: string;
  amount: number;
  shortCode: string;
  accountReference: string | null;
  paidAt: string;
  payer: { msisdn: string | null; name: string };
  raw: RawC2bTransaction;
}

/** Reads a C2B validation or confirmation callback. Returns null if it isn't one. */
export function parseC2bTransaction(body: unknown): C2bPayment | null {
  const tx = body as RawC2bTransaction | null;
  if (!tx || typeof tx.TransID !== "string" || tx.TransAmount === undefined) return null;
  const amount = Number(tx.TransAmount);
  if (!Number.isFinite(amount)) return null;
  return {
    receipt: tx.TransID,
    amount,
    shortCode: String(tx.BusinessShortCode ?? ""),
    accountReference: tx.BillRefNumber || null,
    paidAt: String(tx.TransTime ?? ""),
    payer: {
      msisdn: tx.MSISDN || null,
      name: [tx.FirstName, tx.MiddleName, tx.LastName].filter(Boolean).join(" "),
    },
    raw: tx,
  };
}
