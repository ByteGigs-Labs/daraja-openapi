import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMock, SANDBOX_PASSKEY } from "../../mock/src/server.js";
import { Daraja, DarajaError, DarajaValidationError, parseStkCallback } from "../src/index.js";
import { callbackReceiver } from "../../../test/callback-receiver.js";

let mock: ReturnType<typeof createMock>;
let receiver: Awaited<ReturnType<typeof callbackReceiver>>;
let daraja: Daraja;
let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  mock = createMock({ callbackDelayMs: 60 });
  const baseUrl = await mock.listen();
  receiver = await callbackReceiver();
  fetchSpy = vi.fn((...args: Parameters<typeof fetch>) => fetch(...args));
  daraja = new Daraja({
    consumerKey: "mock-consumer-key",
    consumerSecret: "mock-consumer-secret",
    baseUrl,
    shortCode: "174379",
    passkey: SANDBOX_PASSKEY,
    fetch: fetchSpy as unknown as typeof fetch,
  });
});

afterEach(async () => {
  await mock.close();
  await receiver.close();
});

const oauthCalls = () => fetchSpy.mock.calls.filter(([url]) => String(url).includes("/oauth/")).length;

describe("Daraja client against the mock", () => {
  it("runs a full payment: prompt, callback, confirmation", async () => {
    const response = await daraja.stkPush({
      amount: 150,
      phone: "0708 374 149",
      callbackUrl: receiver.url,
      accountReference: "INV-1001",
      description: "Invoice 1001",
    });
    expect(response.ResponseCode).toBe("0");

    const result = parseStkCallback(await receiver.next());
    expect(result).toMatchObject({ paid: true, amount: 150, phone: "254708374149", checkoutRequestId: response.CheckoutRequestID });

    const status = await daraja.stkQuery({ checkoutRequestId: response.CheckoutRequestID });
    expect(status.state).toBe("paid");
  });

  it("treats ResultCode 4999 as still processing, not failed", async () => {
    // Seen in the sandbox on 4 December 2026: the query said 4999, then the payment went through.
    const response = await daraja.stkPush({
      amount: 50,
      phone: "254700000006",
      callbackUrl: receiver.url,
      accountReference: "INV-6",
      description: "Processing",
    });
    expect((await daraja.stkQuery({ checkoutRequestId: response.CheckoutRequestID })).state).toBe("pending");
    const status = await daraja.waitForStkResult({
      checkoutRequestId: response.CheckoutRequestID,
      initialDelayMs: 100,
      intervalMs: 1000,
      timeoutMs: 5000,
    });
    expect(status.state).toBe("paid");
  });

  it("recovers a payment whose callback never arrived", async () => {
    const response = await daraja.stkPush({
      amount: 50,
      phone: "254700000005",
      callbackUrl: receiver.url,
      accountReference: "INV-2",
      description: "Lost callback",
    });
    expect((await daraja.stkQuery({ checkoutRequestId: response.CheckoutRequestID })).state).toBe("pending");
    const status = await daraja.waitForStkResult({
      checkoutRequestId: response.CheckoutRequestID,
      initialDelayMs: 100,
      intervalMs: 1000,
      timeoutMs: 5000,
    });
    expect(status.state).toBe("paid");
    expect(receiver.received).toHaveLength(0);
  });

  it("explains a failed payment", async () => {
    const response = await daraja.stkPush({
      amount: 50,
      phone: "254700000001",
      callbackUrl: receiver.url,
      accountReference: "INV-3",
      description: "Cancelled",
    });
    await receiver.next();
    const status = await daraja.stkQuery({ checkoutRequestId: response.CheckoutRequestID });
    expect(status).toMatchObject({ state: "failed", resultCode: 1032, meaning: "The customer cancelled the payment" });
  });

  it("reports Daraja's rate limit clearly, as the sandbox showed on 2026-12-01", async () => {
    const limited = createMock({ callbackDelayMs: 60, queryMinIntervalMs: 1500 });
    const client = new Daraja({
      consumerKey: "mock-consumer-key",
      consumerSecret: "mock-consumer-secret",
      baseUrl: await limited.listen(),
      shortCode: "174379",
      passkey: SANDBOX_PASSKEY,
    });
    try {
      const { CheckoutRequestID } = await client.stkPush({
        amount: 20,
        phone: "0708374149",
        callbackUrl: receiver.url,
        accountReference: "RL-1",
        description: "Rate limit",
      });
      const error = await client.stkQuery({ checkoutRequestId: CheckoutRequestID }).catch((caught) => caught);
      expect(error).toBeInstanceOf(DarajaError);
      expect(error).toMatchObject({ status: 429, isRateLimited: true, retryAfterMs: 2000, responseBody: "Too Many Requests" });
      expect(error.message).toMatch(/rate-limiting/);

      // waitForStkResult backs off through the 429s and still gets the answer.
      const status = await client.waitForStkResult({
        checkoutRequestId: CheckoutRequestID,
        initialDelayMs: 0,
        intervalMs: 1000,
        timeoutMs: 12_000,
      });
      expect(status.state).toBe("paid");
    } finally {
      await limited.close();
    }
  });

  it("caches the token and shares one request between concurrent calls", async () => {
    await Promise.all([daraja.accessToken(), daraja.accessToken(), daraja.accessToken()]);
    await daraja.accessToken();
    expect(oauthCalls()).toBe(1);
  });

  it("drops a rejected token so the next call fetches a new one", async () => {
    await daraja.accessToken();
    await fetch(`${daraja.baseUrl}/__mock/reset`, { method: "POST" });
    await expect(daraja.stkQuery({ checkoutRequestId: "ws_CO_missing" })).rejects.toBeInstanceOf(DarajaError);
    await expect(daraja.stkQuery({ checkoutRequestId: "ws_CO_missing" })).rejects.toMatchObject({ status: 400 });
    expect(oauthCalls()).toBe(2);
  });

  it("validates before sending, so Daraja never sees a bad request", async () => {
    const base = { amount: 10, phone: "0708374149", callbackUrl: receiver.url, accountReference: "A", description: "B" };
    await expect(daraja.stkPush({ ...base, amount: 10.5 })).rejects.toThrow(DarajaValidationError);
    await expect(daraja.stkPush({ ...base, phone: "0812345678" })).rejects.toThrow(/phone/);
    await expect(daraja.stkPush({ ...base, accountReference: "THIRTEEN-CHAR" })).rejects.toThrow(/at most 12/);
    await expect(daraja.stkPush({ ...base, description: "fourteen chars" })).rejects.toThrow(/at most 13/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses http callbacks against real Daraja", async () => {
    const real = new Daraja({ consumerKey: "k", consumerSecret: "s", shortCode: "174379", passkey: "p", fetch: fetchSpy as unknown as typeof fetch });
    await expect(
      real.stkPush({ amount: 1, phone: "0708374149", callbackUrl: "http://example.com/cb", accountReference: "A", description: "B" }),
    ).rejects.toThrow(/https/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("turns Daraja errors and network failures into DarajaError", async () => {
    const wrong = new Daraja({ consumerKey: "wrong", consumerSecret: "wrong", baseUrl: daraja.baseUrl, shortCode: "174379", passkey: SANDBOX_PASSKEY });
    await expect(wrong.accessToken()).rejects.toMatchObject({ name: "DarajaError", errorCode: "400.008.01" });

    const offline = new Daraja({ consumerKey: "k", consumerSecret: "s", baseUrl: "http://127.0.0.1:9", timeoutMs: 2000 });
    await expect(offline.accessToken()).rejects.toThrow(/Could not reach Daraja/);
  });

  it("never exposes credentials when logged or serialised", () => {
    const text = JSON.stringify(daraja);
    expect(text).not.toContain("mock-consumer-secret");
    expect(text).not.toContain(SANDBOX_PASSKEY);
  });
});
