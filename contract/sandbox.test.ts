import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Daraja, DarajaError } from "../packages/typescript/src/index.js";
import { conforms } from "../test/spec.js";

/**
 * Contract tests against the real Daraja sandbox. They run only when the
 * sandbox credentials are set (as GitHub Actions secrets in CI), and they
 * write contract/results.json, which CI uses to open an issue on drift.
 *
 * DARAJA_CONSUMER_KEY, DARAJA_CONSUMER_SECRET: your sandbox app
 * DARAJA_SHORTCODE, DARAJA_PASSKEY: the sandbox Lipa na M-PESA shortcode and passkey
 * DARAJA_TEST_PHONE: optional; the sandbox test number to prompt
 *
 * Optional, for C2B and the initiator APIs (from your sandbox app's test credentials):
 * DARAJA_C2B_SHORTCODE: the sandbox C2B shortcode ("Shortcode 1", 600xxx)
 * DARAJA_INITIATOR_NAME, DARAJA_INITIATOR_PASSWORD: the sandbox API initiator
 * DARAJA_CERTIFICATE: Safaricom's sandbox certificate, as PEM text
 *
 * The initiator APIs answer asynchronously at ResultURL, which CI cannot receive,
 * so these tests check that Daraja accepts the request as the spec describes it
 * and that its immediate answer matches the spec.
 */
const env = process.env;
const ready = Boolean(env.DARAJA_CONSUMER_KEY && env.DARAJA_CONSUMER_SECRET && env.DARAJA_SHORTCODE && env.DARAJA_PASSKEY);
const results: Record<string, { passed: boolean; detail: string }> = {};

/** Daraja's answer when the sandbox app doesn't include an API product. Not drift. */
const productMissing = (error: unknown) =>
  error instanceof DarajaError && error.status === 401 && /no apiproduct match/i.test(error.message);

const skipped = (operation: string, error: unknown) => {
  results[operation] = { passed: true, detail: `skipped: ${describe_(error)}` };
  console.warn(`${operation} skipped: the sandbox app doesn't have this API product enabled.`);
};

const record = (operation: string, problems: string[]) => {
  results[operation] = { passed: problems.length === 0, detail: scrub(problems.join("; ")) };
  expect(problems).toEqual([]);
};

describe.runIf(ready)("Daraja sandbox contract", () => {
  let daraja: Daraja;
  let checkoutRequestId = "";

  beforeAll(() => {
    daraja = new Daraja({
      consumerKey: env.DARAJA_CONSUMER_KEY ?? "",
      consumerSecret: env.DARAJA_CONSUMER_SECRET ?? "",
      environment: "sandbox",
      shortCode: env.DARAJA_SHORTCODE,
      passkey: env.DARAJA_PASSKEY,
    });
  });

  it("generateAccessToken returns a token that matches the spec", async () => {
    const response = await fetch("https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials", {
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.DARAJA_CONSUMER_KEY}:${env.DARAJA_CONSUMER_SECRET}`).toString("base64")}`,
      },
    });
    record("generateAccessToken", response.ok ? conforms("AccessToken", await response.json()) : [`HTTP ${response.status}`]);
  });

  it("stkPush is accepted and matches the spec", async () => {
    const response = await daraja.stkPush({
      amount: 1,
      phone: env.DARAJA_TEST_PHONE ?? "254708374149",
      callbackUrl: "https://example.com/daraja-openapi/contract",
      accountReference: "CONTRACT",
      description: "Contract test",
    });
    checkoutRequestId = response.CheckoutRequestID;
    record("stkPush", conforms("StkPushResponse", response));
  });

  it("stkPushQuery answers with the spec's shapes", async () => {
    // The sandbox rate-limits a query sent right after the push (seen 2026-12-01),
    // so wait first and back off on 429, as the spec now tells clients to.
    let wait = 5000;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        const status = await daraja.stkQuery({ checkoutRequestId });
        record("stkPushQuery", status.state === "pending" ? [] : conforms("StkPushQueryResponse", status.raw));
        return;
      } catch (error) {
        lastError = error;
        if (!(error instanceof DarajaError && error.isRateLimited)) break;
        wait = Math.max(error.retryAfterMs ?? 0, wait * 2);
      }
    }
    const problems =
      lastError instanceof DarajaError
        ? [`HTTP ${lastError.status} ${lastError.errorCode ?? ""}: ${lastError.message} | body: ${lastError.responseBody ?? ""}`]
        : [String(lastError)];
    record("stkPushQuery", problems);
  }, 120_000);

  it("dynamicQr returns a PNG and matches the spec", async () => {
    try {
      const qr = await daraja.dynamicQr({
        merchantName: "daraja-openapi",
        reference: "CONTRACT",
        amount: 1,
        type: "paybill",
        to: env.DARAJA_SHORTCODE ?? "174379",
      });
      const problems = conforms("DynamicQrResponse", qr);
      if (Buffer.from(qr.QRCode ?? "", "base64").subarray(1, 4).toString() !== "PNG") problems.push("QRCode is not a PNG");
      record("dynamicQr", problems);
    } catch (error) {
      if (productMissing(error)) return skipped("dynamicQr", error);
      record("dynamicQr", [describe_(error)]);
    }
  });

  it.runIf(Boolean(env.DARAJA_C2B_SHORTCODE))("c2bRegisterUrl and c2bSimulate are accepted", async () => {
    const c2b = { shortCode: env.DARAJA_C2B_SHORTCODE };
    try {
      const registered = await daraja.c2bRegisterUrls({
        ...c2b,
        confirmationUrl: "https://example.com/daraja-openapi/c2b/confirmation",
        validationUrl: "https://example.com/daraja-openapi/c2b/validation",
      });
      record("c2bRegisterUrl", conforms("C2bRegisterUrlResponse", registered));
    } catch (error) {
      if (productMissing(error)) return skipped("c2bRegisterUrl", error);
      record("c2bRegisterUrl", [describe_(error)]);
    }
    try {
      const simulated = await daraja.c2bSimulate({ ...c2b, amount: 1, phone: env.DARAJA_TEST_PHONE ?? "254708374149", accountReference: "CONTRACT" });
      record("c2bSimulate", conforms("C2bRegisterUrlResponse", simulated));
    } catch (error) {
      record("c2bSimulate", [describe_(error)]);
    }
  });

  const initiatorReady = Boolean(
    env.DARAJA_C2B_SHORTCODE && env.DARAJA_INITIATOR_NAME && env.DARAJA_INITIATOR_PASSWORD && env.DARAJA_CERTIFICATE,
  );

  it.runIf(initiatorReady)("the initiator APIs accept requests shaped like the spec", async () => {
    const business = new Daraja({
      consumerKey: env.DARAJA_CONSUMER_KEY ?? "",
      consumerSecret: env.DARAJA_CONSUMER_SECRET ?? "",
      environment: "sandbox",
      shortCode: env.DARAJA_C2B_SHORTCODE,
      initiatorName: env.DARAJA_INITIATOR_NAME,
      initiatorPassword: env.DARAJA_INITIATOR_PASSWORD,
      certificate: env.DARAJA_CERTIFICATE,
    });
    const urls = {
      resultUrl: "https://example.com/daraja-openapi/result",
      timeoutUrl: "https://example.com/daraja-openapi/timeout",
    };
    const phone = env.DARAJA_TEST_PHONE ?? "254708374149";
    const calls: [string, () => Promise<unknown>][] = [
      ["b2cPayment", () => business.b2cPayment({ originatorConversationId: `contract-${Date.now()}`, amount: 10, phone, remarks: "Contract test", ...urls })],
      ["b2bPayment", () => business.b2bPayment({ amount: 1, to: "000000", accountReference: "CONTRACT", remarks: "Contract test", ...urls })],
      ["accountBalance", () => business.accountBalance({ remarks: "Contract test", ...urls })],
      ["transactionStatus", () => business.transactionStatus({ transactionId: "OEI2AK4Q16", remarks: "Contract test", ...urls })],
      ["reversal", () => business.reversal({ transactionId: "OEI2AK4Q16", amount: 1, remarks: "Contract test", ...urls })],
    ];
    const failures: string[] = [];
    for (const [operation, call] of calls) {
      try {
        const problems = conforms("AsyncAccepted", await call());
        results[operation] = { passed: problems.length === 0, detail: scrub(problems.join("; ")) };
      } catch (error) {
        if (productMissing(error)) skipped(operation, error);
        else results[operation] = { passed: false, detail: describe_(error) };
      }
      if (!results[operation]?.passed) failures.push(`${operation}: ${results[operation]?.detail}`);
      await new Promise((resolve) => setTimeout(resolve, 2000)); // stay clear of the rate limit
    }
    expect(failures).toEqual([]);
  }, 120_000);

  afterAll(() => {
    // Only operation names, pass/fail and scrubbed details reach this file, which is
    // uploaded as an artifact of a public repository (CodeQL js/http-to-file-access).
    const safe = Object.fromEntries(
      Object.entries(results)
        .filter(([operation]) => /^[A-Za-z]{1,40}$/.test(operation))
        .map(([operation, result]) => [operation, { passed: result.passed === true, detail: scrub(String(result.detail ?? "")) }]),
    );
    writeFileSync(
      new URL("./results.json", import.meta.url),
      JSON.stringify({ checkedAt: new Date().toISOString(), results: safe }, null, 2),
    );
  });
});

/**
 * What a failure looks like in the public log, artifact and drift issue. Daraja's
 * raw body is never included: only its status, error code and a scrubbed, short
 * message, with anything that looks like a phone number, token or secret masked.
 */
export function scrub(text: string): string {
  return text
    .replace(/\b(?:254|0)?[17]\d{8}\b/g, "[phone]")
    .replace(/\b[A-Za-z0-9+/_-]{24,}={0,2}/g, "[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 200);
}

function describe_(error: unknown) {
  if (error instanceof DarajaError) {
    return scrub(`HTTP ${error.status ?? "?"} ${error.errorCode ?? ""}: ${error.message}`.trim());
  }
  return scrub(error instanceof Error ? error.message : String(error));
}

describe.skipIf(ready)("Daraja sandbox contract", () => {
  it("is skipped: sandbox credentials are not set", () => undefined);
});
