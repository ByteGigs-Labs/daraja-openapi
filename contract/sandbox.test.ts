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
    try {
      const status = await daraja.stkQuery({ checkoutRequestId });
      record("stkPushQuery", status.state === "pending" ? [] : conforms("StkPushQueryResponse", status.raw));
    } catch (error) {
      const problems = error instanceof DarajaError ? [`${error.errorCode}: ${error.message}`] : [String(error)];
      record("stkPushQuery", problems);
    }
  });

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
