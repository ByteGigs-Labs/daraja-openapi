import { DarajaValidationError } from "./errors.js";

/**
 * Daraja timestamps are Kenyan time (EAT, UTC+3, no daylight saving),
 * formatted YYYYMMDDHHmmss, whatever time zone your server runs in.
 */
export function darajaTimestamp(date: Date = new Date()): string {
  const eat = new Date(date.getTime() + 3 * 3600_000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${eat.getUTCFullYear()}${pad(eat.getUTCMonth() + 1)}${pad(eat.getUTCDate())}` +
    `${pad(eat.getUTCHours())}${pad(eat.getUTCMinutes())}${pad(eat.getUTCSeconds())}`
  );
}

/** Reads a Daraja timestamp (string or number, EAT) back into a Date. */
export function parseDarajaTimestamp(value: string | number): Date | null {
  const text = String(value);
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(text);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number) as [number, number, number, number, number, number, number];
  const date = new Date(Date.UTC(y, mo - 1, d, h - 3, mi, s));
  // Date.UTC rolls month 13 into the next year; only accept dates that round-trip.
  return Number.isNaN(date.getTime()) || darajaTimestamp(date) !== text ? null : date;
}

/** Base64 of shortcode + passkey + timestamp, as STK Push and STK Query require. */
export function stkPassword(shortCode: string, passkey: string, timestamp: string): string {
  return Buffer.from(`${shortCode}${passkey}${timestamp}`, "utf8").toString("base64");
}

/**
 * Turns the ways Kenyans write a phone number into Daraja's format:
 * 0712 345 678, +254 712 345 678, 712345678 and 0112345678 all work.
 */
export function normalizePhone(input: string): string {
  const digits = String(input).replace(/[\s\-().]/g, "").replace(/^\+/, "");
  let national: string;
  if (/^254[71]\d{8}$/.test(digits)) national = digits.slice(3);
  else if (/^0[71]\d{8}$/.test(digits)) national = digits.slice(1);
  else if (/^[71]\d{8}$/.test(digits)) national = digits;
  else throw new DarajaValidationError("phone", `"${input}" is not a Kenyan mobile number`);
  return `254${national}`;
}

export function requireShortCode(field: string, value: string): string {
  const text = String(value ?? "").trim();
  if (!/^\d{5,7}$/.test(text)) throw new DarajaValidationError(field, "must be a 5–7 digit paybill or till number");
  return text;
}

export function requireLength(field: string, value: string, max: number): string {
  const text = String(value ?? "").trim();
  if (!text) throw new DarajaValidationError(field, "is required");
  if (text.length > max) throw new DarajaValidationError(field, `must be at most ${max} characters (got ${text.length})`);
  return text;
}

export function requireCallbackUrl(value: string, allowHttp: boolean, field = "callbackUrl"): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DarajaValidationError(field, "must be a full URL");
  }
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new DarajaValidationError(field, "must use https://");
  }
  return url.toString();
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The Daraja base URL. Your consumer secret travels to it, so it must be https,
 * except for a mock on this machine. Trailing slashes are trimmed without a
 * regular expression (a backtracking pattern here is a ReDoS risk).
 */
export function requireBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DarajaValidationError("baseUrl", "must be a full URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
    throw new DarajaValidationError("baseUrl", "must use https:// (http is allowed only for localhost)");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new DarajaValidationError("baseUrl", "must not contain credentials, a query or a fragment");
  }
  let text = url.toString();
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 47 /* "/" */) end--;
  text = text.slice(0, end);
  return text;
}

export function isLocalBaseUrl(baseUrl: string): boolean {
  return LOCAL_HOSTS.has(new URL(baseUrl).hostname);
}
