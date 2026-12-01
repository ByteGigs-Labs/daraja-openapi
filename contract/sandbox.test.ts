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
 */
const env = process.env;
const ready = Boolean(env.DARAJA_CONSUMER_KEY && env.DARAJA_CONSUMER_SECRET && env.DARAJA_SHORTCODE && env.DARAJA_PASSKEY);
const results: Record<string, { passed: boolean; detail: string }> = {};

const record = (operation: string, problems: string[]) => {
  results[operation] = { passed: problems.length === 0, detail: problems.join("; ") };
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

  afterAll(() => {
    writeFileSync(
      new URL("./results.json", import.meta.url),
      JSON.stringify({ checkedAt: new Date().toISOString(), results }, null, 2),
    );
  });
});

describe.skipIf(ready)("Daraja sandbox contract", () => {
  it("is skipped: sandbox credentials are not set", () => undefined);
});
