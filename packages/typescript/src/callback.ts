import type { components } from "./generated/schema.js";
import { DarajaValidationError } from "./errors.js";
import { parseDarajaTimestamp } from "./helpers.js";
import { describeStkResult } from "./results.js";

export type RawStkCallback = components["schemas"]["StkCallback"];

export interface StkResult {
  merchantRequestId: string;
  checkoutRequestId: string;
  paid: boolean;
  resultCode: number;
  resultDesc: string;
  /** A plain-language explanation of `resultCode`. */
  meaning: string;
  /** Present only when paid. */
  amount: number | null;
  receipt: string | null;
  phone: string | null;
  transactionDate: Date | null;
}

/**
 * Turns the callback Daraja POSTs to your CallBackURL into a flat, typed result.
 *
 * Daraja callbacks are not signed: treat this as a notification, and confirm
 * with `stkQuery` (or a verifying gateway) before you deliver goods.
 */
export function parseStkCallback(body: unknown): StkResult {
  const callback = (body as RawStkCallback | null)?.Body?.stkCallback;
  if (!callback || typeof callback !== "object") {
    throw new DarajaValidationError("body", "is not an STK Push callback (missing Body.stkCallback)");
  }
  const { MerchantRequestID, CheckoutRequestID, ResultCode, ResultDesc } = callback;
  if (typeof CheckoutRequestID !== "string" || !CheckoutRequestID) {
    throw new DarajaValidationError("CheckoutRequestID", "is missing");
  }
  const code = Number(ResultCode);
  if (!Number.isInteger(code)) throw new DarajaValidationError("ResultCode", "is not a number");

  const items = new Map<string, string | number | undefined>();
  for (const item of callback.CallbackMetadata?.Item ?? []) {
    if (item && typeof item.Name === "string") items.set(item.Name, item.Value);
  }
  const paid = code === 0;
  const amount = items.get("Amount");
  const receipt = items.get("MpesaReceiptNumber");
  const phone = items.get("PhoneNumber");
  const date = items.get("TransactionDate");

  return {
    merchantRequestId: String(MerchantRequestID ?? ""),
    checkoutRequestId: CheckoutRequestID,
    paid,
    resultCode: code,
    resultDesc: String(ResultDesc ?? ""),
    meaning: describeStkResult(code),
    amount: paid && amount !== undefined && Number.isFinite(Number(amount)) ? Number(amount) : null,
    receipt: paid && receipt !== undefined ? String(receipt) : null,
    phone: paid && phone !== undefined ? String(phone) : null,
    transactionDate: paid && date !== undefined ? parseDarajaTimestamp(date) : null,
  };
}
