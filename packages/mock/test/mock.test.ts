import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMock, SANDBOX_PASSKEY } from "../src/server.js";
import { callbackReceiver } from "../../../test/callback-receiver.js";
import { conforms } from "../../../test/spec.js";

const basic = `Basic ${Buffer.from("mock-consumer-key:mock-consumer-secret").toString("base64")}`;
const timestamp = "20261130101000";
const password = Buffer.from(`174379${SANDBOX_PASSKEY}${timestamp}`).toString("base64");

let mock: ReturnType<typeof createMock>;
let base: string;
let receiver: Awaited<ReturnType<typeof callbackReceiver>>;

beforeEach(async () => {
  mock = createMock({ callbackDelayMs: 50 });
  base = await mock.listen();
  receiver = await callbackReceiver();
});

afterEach(async () => {
  await mock.close();
  await receiver.close();
});

async function token() {
  const response = await fetch(`${base}/oauth/v1/generate?grant_type=client_credentials`, { headers: { Authorization: basic } });
  const body = await response.json();
  expect(conforms("AccessToken", body)).toEqual([]);
  return body.access_token as string;
}

function stkBody(phone = "254708374149", overrides: Record<string, unknown> = {}) {
  return {
    BusinessShortCode: "174379",
    Password: password,
    Timestamp: timestamp,
    TransactionType: "CustomerPayBillOnline",
    Amount: 10,
    PartyA: phone,
    PartyB: "174379",
    PhoneNumber: phone,
    CallBackURL: receiver.url,
    AccountReference: "INV-1",
    TransactionDesc: "Test",
    ...overrides,
  };
}

async function push(body: Record<string, unknown>, auth?: string) {
  return fetch(`${base}/mpesa/stkpush/v1/processrequest`, {
    method: "POST",
    headers: { Authorization: auth ?? `Bearer ${await token()}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("daraja mock", () => {
  it("issues tokens only for the right credentials", async () => {
    await token();
    const bad = await fetch(`${base}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: "Basic d3Jvbmc6d3Jvbmc=" },
    });
    expect(bad.status).toBe(400);
    expect(conforms("Error", await bad.json())).toEqual([]);
  });

  it("accepts an STK Push and sends a callback that matches the spec", async () => {
    const response = await push(stkBody());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(conforms("StkPushResponse", body)).toEqual([]);

    const callback = (await receiver.next()) as { Body: { stkCallback: Record<string, unknown> } };
    expect(conforms("StkCallback", callback)).toEqual([]);
    expect(callback.Body.stkCallback.CheckoutRequestID).toBe(body.CheckoutRequestID);
    expect(callback.Body.stkCallback.ResultCode).toBe(0);
  });

  it.each([
    ["254700000001", 1032],
    ["254700000002", 1],
    ["254700000003", 1037],
    ["254700000004", 2001],
  ])("test number %s ends with result %i and no payment details", async (phone, code) => {
    await push(stkBody(phone));
    const callback = (await receiver.next()) as { Body: { stkCallback: Record<string, unknown> } };
    expect(conforms("StkCallback", callback)).toEqual([]);
    expect(callback.Body.stkCallback.ResultCode).toBe(code);
    expect(callback.Body.stkCallback.CallbackMetadata).toBeUndefined();
  });

  it("reports pending, then the result, through the STK Push Query", async () => {
    const auth = `Bearer ${await token()}`;
    const { CheckoutRequestID } = await (await push(stkBody("254700000005"), auth)).json();
    const query = () =>
      fetch(`${base}/mpesa/stkpushquery/v1/query`, {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify({ BusinessShortCode: "174379", Password: password, Timestamp: timestamp, CheckoutRequestID }),
      });
    const pending = await query();
    expect(pending.status).toBe(500);
    const pendingBody = await pending.json();
    expect(pendingBody.errorCode).toBe("500.001.1001");
    expect(conforms("Error", pendingBody)).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 120));
    const done = await query();
    const doneBody = await done.json();
    expect(conforms("StkPushQueryResponse", doneBody)).toEqual([]);
    expect(doneBody.ResultCode).toBe("0");
    // 254700000005 pays but never calls back, to test reconciliation.
    expect(receiver.received).toHaveLength(0);
  });

  it.each([
    ["Amount", { Amount: 0 }],
    ["PhoneNumber", { PhoneNumber: "0712345678" }],
    ["AccountReference", { AccountReference: "THIRTEEN-CHAR" }],
    ["TransactionDesc", { TransactionDesc: "fourteen chars" }],
    ["CallBackURL", { CallBackURL: "http://example.com/callback" }],
    ["TransactionType", { TransactionType: "Other" }],
    ["Password", { Password: "bm9wZQ==" }],
  ])("rejects an invalid %s like Daraja does", async (field, overrides) => {
    const response = await push(stkBody("254708374149", overrides));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(conforms("Error", body)).toEqual([]);
    expect(body.errorMessage).toContain(field);
  });

  it("rate-limits a query that comes too soon, like the sandbox", async () => {
    await mock.close();
    mock = createMock({ callbackDelayMs: 50, queryMinIntervalMs: 1000 });
    base = await mock.listen();
    const auth = `Bearer ${await token()}`;
    const { CheckoutRequestID } = await (await push(stkBody(), auth)).json();
    const query = await fetch(`${base}/mpesa/stkpushquery/v1/query`, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify({ BusinessShortCode: "174379", Password: password, Timestamp: timestamp, CheckoutRequestID }),
    });
    expect(query.status).toBe(429);
    expect(query.headers.get("retry-after")).toBe("1");
  });

  it("rejects requests without a valid token", async () => {
    const response = await push(stkBody(), "Bearer not-a-token");
    expect(response.status).toBe(401);
  });

  it("refuses oversized and malformed bodies", async () => {
    const auth = `Bearer ${await token()}`;
    const huge = await fetch(`${base}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: { Authorization: auth },
      body: "x".repeat(70 * 1024),
    });
    expect(huge.status).toBe(400);
    const broken = await fetch(`${base}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: { Authorization: auth },
      body: "{not json",
    });
    expect(broken.status).toBe(400);
  });
});
