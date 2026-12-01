import { execFileSync } from "node:child_process";
import { constants, privateDecrypt } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMock } from "../../mock/src/server.js";
import { callbackReceiver } from "../../../test/callback-receiver.js";
import { conforms } from "../../../test/spec.js";
import {
  Daraja,
  DarajaError,
  DarajaValidationError,
  parseAccountBalance,
  parseAsyncResult,
  parseC2bTransaction,
  securityCredential,
} from "../src/index.js";

// A throwaway self-signed certificate stands in for Safaricom's, so the
// credential can be decrypted and checked. Generated per run; never committed.
let certDir: string;
let certPem: string;
let keyPem: string;

beforeAll(() => {
  certDir = mkdtempSync(join(tmpdir(), "daraja-cert-"));
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=daraja-test",
    "-keyout", join(certDir, "key.pem"), "-out", join(certDir, "cert.pem"),
  ], { stdio: "ignore" });
  certPem = readFileSync(join(certDir, "cert.pem"), "utf8");
  keyPem = readFileSync(join(certDir, "key.pem"), "utf8");
});

afterAll(() => rmSync(certDir, { recursive: true, force: true }));

let mock: ReturnType<typeof createMock>;
let receiver: Awaited<ReturnType<typeof callbackReceiver>>;
let daraja: Daraja;

beforeEach(async () => {
  mock = createMock({ callbackDelayMs: 30 });
  const baseUrl = await mock.listen();
  receiver = await callbackReceiver();
  daraja = new Daraja({
    consumerKey: "mock-consumer-key",
    consumerSecret: "mock-consumer-secret",
    baseUrl,
    shortCode: "600996",
    passkey: "unused",
    initiatorName: "testapi",
    initiatorPassword: "Safaricom123!!",
    certificate: certPem,
  });
});

afterEach(async () => {
  await mock.close();
  await receiver.close();
});

const urls = () => ({ resultUrl: receiver.at("/result"), timeoutUrl: receiver.at("/timeout") });

async function asyncResult() {
  const body = await receiver.next();
  expect(conforms("AsyncResult", body)).toEqual([]);
  const parsed = parseAsyncResult(body);
  expect(parsed).not.toBeNull();
  return parsed!;
}

describe("security credential", () => {
  it("is the password encrypted with the certificate's public key (PKCS #1 v1.5)", () => {
    const credential = securityCredential("Safaricom123!!", certPem);
    const plain = privateDecrypt({ key: keyPem, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(credential, "base64"));
    expect(plain.toString("utf8")).toBe("Safaricom123!!");
    // Random padding: the same password encrypts differently each time.
    expect(securityCredential("Safaricom123!!", certPem)).not.toBe(credential);
  });

  it("rejects something that isn't a certificate", () => {
    expect(() => securityCredential("x", "not a cert")).toThrow(DarajaValidationError);
  });

  it("is required before calling an initiator API, and never serialised", async () => {
    const bare = new Daraja({ consumerKey: "k", consumerSecret: "s", baseUrl: "http://127.0.0.1:1", shortCode: "600996" });
    await expect(bare.accountBalance({ remarks: "Balance", ...urls() })).rejects.toThrow(/initiatorName/);
    expect(JSON.stringify(daraja)).not.toContain("Safaricom123!!");
  });
});

describe("B2C", () => {
  it("pays a customer and reports the receipt", async () => {
    const accepted = await daraja.b2cPayment({
      originatorConversationId: "order-77-refund",
      amount: 150,
      phone: "0708 374 149",
      remarks: "Refund order 77",
      ...urls(),
    });
    expect(conforms("AsyncAccepted", accepted)).toEqual([]);
    expect(accepted.OriginatorConversationID).toBe("order-77-refund");
    const result = await asyncResult();
    expect(result).toMatchObject({ ok: true, originatorConversationId: "order-77-refund", conversationId: accepted.ConversationID });
    expect(result.params.TransactionAmount).toBe(150);
    expect(result.transactionId).toBe(result.params.TransactionReceipt);
    expect(receiver.paths).toEqual(["/result"]);
  });

  it("reports failures and queue timeouts", async () => {
    await daraja.b2cPayment({ originatorConversationId: "a", amount: 100, phone: "254700000002", remarks: "Payout", ...urls() });
    const failed = await asyncResult();
    expect(failed.ok).toBe(false);
    expect(failed.params).toEqual({});

    await daraja.b2cPayment({ originatorConversationId: "b", amount: 100, phone: "254700000005", remarks: "Payout", ...urls() });
    await receiver.next();
    expect(receiver.paths.at(-1)).toBe("/timeout");
  });

  it("validates before sending money", async () => {
    await expect(
      daraja.b2cPayment({ originatorConversationId: "c", amount: 5, phone: "0708374149", remarks: "x1", ...urls() }),
    ).rejects.toThrow(/at least 10/);
    await expect(
      daraja.b2cPayment({ originatorConversationId: "c", amount: 50, phone: "0708374149", remarks: "Pay", resultUrl: "ftp://x", timeoutUrl: "https://x.example" }),
    ).rejects.toThrow(/resultUrl/);
  });
});

describe("C2B", () => {
  it("registers URLs, then delivers a simulated payment that status and reversal can find", async () => {
    const registered = await daraja.c2bRegisterUrls({
      confirmationUrl: receiver.at("/c2b/confirm"),
      validationUrl: receiver.at("/c2b/validate"),
    });
    expect(conforms("C2bRegisterUrlResponse", registered)).toEqual([]);
    expect(registered.ResponseCode).toBe("0");

    await daraja.c2bSimulate({ amount: 250, phone: "0708374149", accountReference: "INV-1001" });
    const callback = await receiver.next();
    expect(conforms("C2bTransaction", callback)).toEqual([]);
    expect(receiver.paths).toEqual(["/c2b/confirm"]);
    const payment = parseC2bTransaction(callback)!;
    expect(payment).toMatchObject({ amount: 250, accountReference: "INV-1001", shortCode: "600996" });

    await daraja.transactionStatus({ transactionId: payment.receipt, remarks: "Confirm payment", ...urls() });
    const status = await asyncResult();
    expect(status.ok).toBe(true);
    expect(status.params).toMatchObject({ ReceiptNo: payment.receipt, Amount: 250, TransactionStatus: "Completed" });

    await daraja.reversal({ transactionId: payment.receipt, amount: 250, remarks: "Paid twice", ...urls() });
    expect((await asyncResult()).params.OriginalTransactionID).toBe(payment.receipt);
    await daraja.reversal({ transactionId: payment.receipt, amount: 250, remarks: "Paid twice", ...urls() });
    expect((await asyncResult()).ok).toBe(false); // already reversed
  });

  it("refuses to simulate against production", async () => {
    const live = new Daraja({ consumerKey: "k", consumerSecret: "s", environment: "production", shortCode: "600996" });
    await expect(live.c2bSimulate({ amount: 1, phone: "0708374149" })).rejects.toThrow(/sandbox/);
  });
});

describe("B2B, balance and status", () => {
  it("pays a supplier's paybill", async () => {
    const accepted = await daraja.b2bPayment({ amount: 1000, to: "600000", accountReference: "SUP-2201", remarks: "Stock", ...urls() });
    expect(conforms("AsyncAccepted", accepted)).toEqual([]);
    const result = await asyncResult();
    expect(result.ok).toBe(true);
    expect(result.params.Amount).toBe(1000);
  });

  it("reads balances into numbers", async () => {
    await daraja.accountBalance({ remarks: "Daily balance", ...urls() });
    const result = await asyncResult();
    const lines = parseAccountBalance(result.params.AccountBalance);
    expect(lines.find((line) => line.account === "Utility Account")).toMatchObject({ currency: "KES", available: 49217 });
    expect(lines.find((line) => line.account === "Charges Paid Account")?.available).toBe(-220);
  });

  it("says when a transaction does not exist", async () => {
    await daraja.transactionStatus({ transactionId: "NOPE000000", remarks: "Check", ...urls() });
    expect((await asyncResult()).ok).toBe(false);
  });
});

describe("Dynamic QR", () => {
  it("returns a decodable PNG", async () => {
    const qr = await daraja.dynamicQr({ merchantName: "Mama Mboga", reference: "INV-1", amount: 250, type: "till", to: "174379" });
    expect(conforms("DynamicQrResponse", qr)).toEqual([]);
    expect(Buffer.from(qr.QRCode, "base64").subarray(1, 4).toString()).toBe("PNG");
  });

  it("validates the size", async () => {
    await expect(
      daraja.dynamicQr({ merchantName: "M", reference: "R", amount: 1, type: "paybill", to: "174379", size: 5 }),
    ).rejects.toThrow(DarajaValidationError);
  });
});

describe("mock strictness", () => {
  it("rejects a malformed SecurityCredential like Daraja would", async () => {
    const sloppy = new Daraja({
      consumerKey: "mock-consumer-key",
      consumerSecret: "mock-consumer-secret",
      baseUrl: daraja.baseUrl,
      shortCode: "600996",
      initiatorName: "testapi",
      securityCredential: "not base64!",
    });
    await expect(sloppy.accountBalance({ remarks: "Balance", ...urls() })).rejects.toThrow(DarajaError);
  });
});

describe("result parsers", () => {
  it("accept a single ResultParameter as well as a list", () => {
    const parsed = parseAsyncResult({
      Result: {
        ResultType: 0, ResultCode: "0", ResultDesc: "ok", OriginatorConversationID: "o", ConversationID: "c",
        ResultParameters: { ResultParameter: { Key: "AccountBalance", Value: "Working Account|KES|1.00|1.00|0.00|0.00" } },
      },
    });
    expect(parsed?.ok).toBe(true);
    expect(parseAccountBalance(parsed?.params.AccountBalance)).toHaveLength(1);
    expect(parseAsyncResult({ Body: {} })).toBeNull();
    expect(parseC2bTransaction({ hello: "world" })).toBeNull();
  });
});
