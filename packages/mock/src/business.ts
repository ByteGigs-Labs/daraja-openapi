import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * The asynchronous Daraja APIs: C2B, B2C, B2B, reversal, transaction status,
 * account balance, plus Dynamic QR. Each accepts the request like Daraja, then
 * POSTs the outcome to ResultURL (or QueueTimeOutURL) a moment later.
 *
 * B2C test numbers:
 *   254700000002 insufficient balance in the B2C account (ResultCode 1)
 *   254700000005 the request times out in M-PESA's queue (QueueTimeOutURL only)
 *   any other valid number: paid
 */

export interface BusinessContext {
  delay: number;
  log: (line: string) => void;
  timers: Set<NodeJS.Timeout>;
  /** Receipts the mock has issued, so status and reversal can find them. */
  receipts: Map<string, { amount: number; party: string; kind: string; reversed: boolean }>;
  c2bUrls: Map<string, { confirmation: string; validation: string; responseType: string }>;
  c2bValidation: boolean;
  securityCredential: string | null;
  urlAllowed: (value: string) => boolean;
  receiptNumber: () => string;
  json: (res: ServerResponse, status: number, body: unknown) => void;
  error: (res: ServerResponse, status: number, code: string, message: string) => void;
  readJson: (req: IncomingMessage) => Promise<Record<string, unknown> | null>;
}

const MSISDN = /^254(7|1)\d{8}$/;
const SHORTCODE = /^\d{5,7}$/;
// A real 1x1 PNG, so clients can decode what they get.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function conversationId() {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  return `AG_${date}_${randomBytes(10).toString("hex")}`;
}

function eatNow() {
  const eat = new Date(Date.now() + 3 * 3600_000);
  return eat.toISOString().replace(/\D/g, "").slice(0, 14);
}

type Params = { Key: string; Value: string | number }[];

export async function handleBusiness(
  ctx: BusinessContext,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const routes: Record<string, (body: Record<string, unknown>) => void> = {
    "/mpesa/c2b/v2/registerurl": (body) => c2bRegister(ctx, body, res),
    "/mpesa/c2b/v1/registerurl": (body) => c2bRegister(ctx, body, res),
    "/mpesa/c2b/v2/simulate": (body) => c2bSimulate(ctx, body, res),
    "/mpesa/c2b/v1/simulate": (body) => c2bSimulate(ctx, body, res),
    "/mpesa/b2c/v3/paymentrequest": (body) => b2c(ctx, body, res),
    "/mpesa/b2b/v1/paymentrequest": (body) => b2b(ctx, body, res),
    "/mpesa/reversal/v1/request": (body) => reversal(ctx, body, res),
    "/mpesa/transactionstatus/v1/query": (body) => status(ctx, body, res),
    "/mpesa/accountbalance/v1/query": (body) => balance(ctx, body, res),
    "/mpesa/qrcode/v1/generate": (body) => qr(ctx, body, res),
  };
  const route = routes[path];
  if (!route || req.method !== "POST") return false;
  const body = await ctx.readJson(req);
  if (!body) {
    ctx.error(res, 400, "400.002.02", "Bad Request - Invalid JSON");
    return true;
  }
  route(body);
  return true;
}

function bad(ctx: BusinessContext, res: ServerResponse, field: string) {
  ctx.error(res, 400, "400.002.02", `Bad Request - Invalid ${field}`);
}

function later(ctx: BusinessContext, run: () => Promise<void>) {
  const timer = setTimeout(() => {
    ctx.timers.delete(timer);
    void run();
  }, ctx.delay);
  ctx.timers.add(timer);
}

async function post(ctx: BusinessContext, url: string, body: unknown) {
  try {
    const response = await fetch(url, {
      redirect: "manual",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    ctx.log(`result -> ${url} ${response.status}`);
    return response;
  } catch (error) {
    ctx.log(`result -> ${url} failed: ${(error as Error).message}`);
    return null;
  }
}

/** Shared checks for the initiator APIs. Returns the field that is wrong, or null. */
function initiatorProblem(ctx: BusinessContext, body: Record<string, unknown>, initiatorField: string) {
  if (typeof body[initiatorField] !== "string" || !body[initiatorField]) return initiatorField;
  const credential = body.SecurityCredential;
  if (typeof credential !== "string" || !/^[A-Za-z0-9+/]+=*$/.test(credential) || credential.length < 16) {
    return "SecurityCredential";
  }
  if (ctx.securityCredential !== null && credential !== ctx.securityCredential) return "SecurityCredential";
  if (!ctx.urlAllowed(String(body.ResultURL ?? ""))) return "ResultURL";
  if (!ctx.urlAllowed(String(body.QueueTimeOutURL ?? ""))) return "QueueTimeOutURL";
  const remarks = String(body.Remarks ?? "");
  if (remarks.length < 2 || remarks.length > 100) return "Remarks";
  return null;
}

function accepted(ctx: BusinessContext, res: ServerResponse, originator: string) {
  const conversation = conversationId();
  ctx.json(res, 200, {
    ConversationID: conversation,
    OriginatorConversationID: originator,
    ResponseCode: "0",
    ResponseDescription: "Accept the service request successfully.",
  });
  return conversation;
}

function result(
  originator: string,
  conversation: string,
  code: number,
  desc: string,
  transactionId: string,
  params?: Params,
) {
  const body: { Result: Record<string, unknown> } = {
    Result: {
      ResultType: 0,
      ResultCode: code,
      ResultDesc: desc,
      OriginatorConversationID: originator,
      ConversationID: conversation,
      TransactionID: transactionId,
      ReferenceData: { ReferenceItem: { Key: "QueueTimeoutURL", Value: "https://mock.local/timeout" } },
    },
  };
  if (params && code === 0) body.Result.ResultParameters = { ResultParameter: params };
  return body;
}

function c2bRegister(ctx: BusinessContext, body: Record<string, unknown>, res: ServerResponse) {
  const shortCode = String(body.ShortCode ?? "");
  if (!SHORTCODE.test(shortCode)) return bad(ctx, res, "ShortCode");
  if (body.ResponseType !== "Completed" && body.ResponseType !== "Cancelled") return bad(ctx, res, "ResponseType");
  if (!ctx.urlAllowed(String(body.ConfirmationURL ?? ""))) return bad(ctx, res, "ConfirmationURL");
  if (!ctx.urlAllowed(String(body.ValidationURL ?? ""))) return bad(ctx, res, "ValidationURL");
  ctx.c2bUrls.set(shortCode, {
    confirmation: String(body.ConfirmationURL),
    validation: String(body.ValidationURL),
    responseType: String(body.ResponseType),
  });
  ctx.json(res, 200, {
    OriginatorCoversationID: `${randomBytes(2).readUInt16BE()}-${randomBytes(4).readUInt32BE()}-1`,
    ResponseCode: "0",
    ResponseDescription: "success",
  });
}

function c2bSimulate(ctx: BusinessContext, body: Record<string, unknown>, res: ServerResponse) {
  const shortCode = String(body.ShortCode ?? "");
  const urls = ctx.c2bUrls.get(shortCode);
  if (!SHORTCODE.test(shortCode)) return bad(ctx, res, "ShortCode");
  if (body.CommandID !== "CustomerPayBillOnline" && body.CommandID !== "CustomerBuyGoodsOnline") {
    return bad(ctx, res, "CommandID");
  }
  if (!Number.isInteger(body.Amount) || (body.Amount as number) < 1) return bad(ctx, res, "Amount");
  const msisdn = String(body.Msisdn ?? "");
  if (!MSISDN.test(msisdn)) return bad(ctx, res, "Msisdn");
  if (!urls) return ctx.error(res, 400, "500.003.1001", "Service is currently unreachable. Register your URLs first.");
  ctx.json(res, 200, {
    OriginatorCoversationID: randomUUID(),
    ResponseCode: "0",
    ResponseDescription: "Accept the service request successfully.",
  });
  const receipt = ctx.receiptNumber();
  const tx = {
    TransactionType: body.CommandID === "CustomerPayBillOnline" ? "Pay Bill" : "Buy Goods",
    TransID: receipt,
    TransTime: eatNow(),
    TransAmount: `${body.Amount}.00`,
    BusinessShortCode: shortCode,
    BillRefNumber: String(body.BillRefNumber ?? ""),
    InvoiceNumber: "",
    OrgAccountBalance: "",
    ThirdPartyTransID: "",
    MSISDN: `${msisdn.slice(0, 4)} ***** ${msisdn.slice(-3)}`,
    FirstName: "JOHN",
    MiddleName: "",
    LastName: "DOE",
  };
  later(ctx, async () => {
    if (ctx.c2bValidation) {
      const answer = await post(ctx, urls.validation, tx);
      const decision = answer?.ok ? ((await answer.json().catch(() => null)) as { ResultCode?: unknown } | null) : null;
      const acceptedByMerchant = decision ? String(decision.ResultCode) === "0" : urls.responseType === "Completed";
      if (!acceptedByMerchant) {
        ctx.log(`c2b ${receipt} rejected by validation`);
        return;
      }
    }
    ctx.receipts.set(receipt, { amount: Number(body.Amount), party: msisdn, kind: "c2b", reversed: false });
    await post(ctx, urls.confirmation, tx);
  });
}

function b2c(ctx: BusinessContext, body: Record<string, unknown>, res: ServerResponse) {
  const problem = initiatorProblem(ctx, body, "InitiatorName");
  if (problem) return bad(ctx, res, problem);
  const originator = String(body.OriginatorConversationID ?? "");
  if (!originator) return bad(ctx, res, "OriginatorConversationID");
  if (!["SalaryPayment", "BusinessPayment", "PromotionPayment"].includes(String(body.CommandID))) {
    return bad(ctx, res, "CommandID");
  }
  if (!Number.isInteger(body.Amount) || (body.Amount as number) < 10) return bad(ctx, res, "Amount");
  if (!SHORTCODE.test(String(body.PartyA ?? ""))) return bad(ctx, res, "PartyA");
  const phone = String(body.PartyB ?? "");
  if (!MSISDN.test(phone)) return bad(ctx, res, "PartyB");
  const conversation = accepted(ctx, res, originator);
  const amount = body.Amount as number;
  later(ctx, async () => {
    if (phone === "254700000005") {
      await post(ctx, String(body.QueueTimeOutURL), result(originator, conversation, 1, "Request timed out in the queue", ""));
      return;
    }
    if (phone === "254700000002") {
      await post(
        ctx,
        String(body.ResultURL),
        result(originator, conversation, 1, "The balance is insufficient for the transaction.", ctx.receiptNumber()),
      );
      return;
    }
    const receipt = ctx.receiptNumber();
    ctx.receipts.set(receipt, { amount, party: phone, kind: "b2c", reversed: false });
    await post(
      ctx,
      String(body.ResultURL),
      result(originator, conversation, 0, "The service request is processed successfully.", receipt, [
        { Key: "TransactionAmount", Value: amount },
        { Key: "TransactionReceipt", Value: receipt },
        { Key: "ReceiverPartyPublicName", Value: `${phone} - John Doe` },
        { Key: "TransactionCompletedDateTime", Value: new Date().toISOString() },
        { Key: "B2CUtilityAccountAvailableFunds", Value: 100000 },
        { Key: "B2CWorkingAccountAvailableFunds", Value: 0 },
        { Key: "B2CRecipientIsRegisteredCustomer", Value: "Y" },
        { Key: "B2CChargesPaidAccountAvailableFunds", Value: 0 },
      ]),
    );
  });
}

function b2b(ctx: BusinessContext, body: Record<string, unknown>, res: ServerResponse) {
  const problem = initiatorProblem(ctx, body, "Initiator");
  if (problem) return bad(ctx, res, problem);
  if (body.CommandID !== "BusinessPayBill" && body.CommandID !== "BusinessBuyGoods") return bad(ctx, res, "CommandID");
  if (!Number.isInteger(body.Amount) || (body.Amount as number) < 1) return bad(ctx, res, "Amount");
  if (!SHORTCODE.test(String(body.PartyA ?? ""))) return bad(ctx, res, "PartyA");
  if (!SHORTCODE.test(String(body.PartyB ?? ""))) return bad(ctx, res, "PartyB");
  const reference = String(body.AccountReference ?? "");
  if (!reference || reference.length > 13) return bad(ctx, res, "AccountReference");
  const originator = randomUUID();
  const conversation = accepted(ctx, res, originator);
  later(ctx, async () => {
    const receipt = ctx.receiptNumber();
    ctx.receipts.set(receipt, { amount: body.Amount as number, party: String(body.PartyB), kind: "b2b", reversed: false });
    await post(
      ctx,
      String(body.ResultURL),
      result(originator, conversation, 0, "The service request is processed successfully.", receipt, [
        { Key: "Amount", Value: body.Amount as number },
        { Key: "TransCompletedTime", Value: Number(eatNow()) },
        { Key: "ReceiverPartyPublicName", Value: `${body.PartyB} - Mock Supplier` },
        { Key: "DebitPartyCharges", Value: "" },
        { Key: "Currency", Value: "KES" },
      ]),
    );
  });
}

function reversal(ctx: BusinessContext, body: Record<string, unknown>, res: ServerResponse) {
  const problem = initiatorProblem(ctx, body, "Initiator");
  if (problem) return bad(ctx, res, problem);
  if (body.CommandID !== "TransactionReversal") return bad(ctx, res, "CommandID");
  if (body.RecieverIdentifierType !== "11") return bad(ctx, res, "RecieverIdentifierType");
  const receipt = String(body.TransactionID ?? "");
  if (!receipt) return bad(ctx, res, "TransactionID");
  const originator = randomUUID();
  const conversation = accepted(ctx, res, originator);
  later(ctx, async () => {
    const found = ctx.receipts.get(receipt);
    if (!found) {
      await post(ctx, String(body.ResultURL), result(originator, conversation, 2001, "The transaction does not exist.", ""));
      return;
    }
    if (found.reversed || Number(body.Amount) !== found.amount) {
      const desc = found.reversed ? "The transaction has already been reversed." : "The amount is not the full amount.";
      await post(ctx, String(body.ResultURL), result(originator, conversation, 2002, desc, ""));
      return;
    }
    found.reversed = true;
    const reversalReceipt = ctx.receiptNumber();
    await post(
      ctx,
      String(body.ResultURL),
      result(originator, conversation, 0, "The service request is processed successfully.", reversalReceipt, [
        { Key: "OriginalTransactionID", Value: receipt },
        { Key: "Amount", Value: found.amount },
        { Key: "TransCompletedTime", Value: Number(eatNow()) },
        { Key: "CreditPartyPublicName", Value: found.party },
      ]),
    );
  });
}

function status(ctx: BusinessContext, body: Record<string, unknown>, res: ServerResponse) {
  const problem = initiatorProblem(ctx, body, "Initiator");
  if (problem) return bad(ctx, res, problem);
  if (body.CommandID !== "TransactionStatusQuery") return bad(ctx, res, "CommandID");
  if (!body.TransactionID && !body.OriginatorConversationID) return bad(ctx, res, "TransactionID");
  const originator = randomUUID();
  const conversation = accepted(ctx, res, originator);
  later(ctx, async () => {
    const receipt = String(body.TransactionID ?? "");
    const found = ctx.receipts.get(receipt);
    if (!found) {
      await post(ctx, String(body.ResultURL), result(originator, conversation, 2001, "The transaction does not exist.", ""));
      return;
    }
    await post(
      ctx,
      String(body.ResultURL),
      result(originator, conversation, 0, "The service request is processed successfully.", receipt, [
        { Key: "ReceiptNo", Value: receipt },
        { Key: "Amount", Value: found.amount },
        { Key: "TransactionStatus", Value: found.reversed ? "Reversed" : "Completed" },
        { Key: "ReasonType", Value: found.kind },
        { Key: "DebitPartyName", Value: found.party },
        { Key: "FinalisedTime", Value: Number(eatNow()) },
      ]),
    );
  });
}

function balance(ctx: BusinessContext, body: Record<string, unknown>, res: ServerResponse) {
  const problem = initiatorProblem(ctx, body, "Initiator");
  if (problem) return bad(ctx, res, problem);
  if (body.CommandID !== "AccountBalance") return bad(ctx, res, "CommandID");
  if (!SHORTCODE.test(String(body.PartyA ?? ""))) return bad(ctx, res, "PartyA");
  const originator = randomUUID();
  const conversation = accepted(ctx, res, originator);
  later(ctx, async () => {
    await post(
      ctx,
      String(body.ResultURL),
      result(originator, conversation, 0, "The service request is processed successfully.", ctx.receiptNumber(), [
        {
          Key: "AccountBalance",
          Value:
            "Working Account|KES|46713.00|46713.00|0.00|0.00&Float Account|KES|0.00|0.00|0.00|0.00&Utility Account|KES|49217.00|49217.00|0.00|0.00&Charges Paid Account|KES|-220.00|-220.00|0.00|0.00",
        },
        { Key: "BOCompletedTime", Value: Number(eatNow()) },
      ]),
    );
  });
}

function qr(ctx: BusinessContext, body: Record<string, unknown>, res: ServerResponse) {
  if (!String(body.MerchantName ?? "")) return bad(ctx, res, "MerchantName");
  if (!String(body.RefNo ?? "")) return bad(ctx, res, "RefNo");
  if (!Number.isInteger(body.Amount) || (body.Amount as number) < 1) return bad(ctx, res, "Amount");
  if (!["BG", "WA", "PB", "SM", "SB"].includes(String(body.TrxCode))) return bad(ctx, res, "TrxCode");
  if (!String(body.CPI ?? "")) return bad(ctx, res, "CPI");
  if (!/^\d+$/.test(String(body.Size ?? ""))) return bad(ctx, res, "Size");
  ctx.json(res, 200, {
    ResponseCode: `AG_${new Date().toISOString().slice(0, 10).replace(/-/g, "")}_${randomBytes(10).toString("hex")}`,
    RequestID: `${randomBytes(2).readUInt16BE()}-${randomBytes(4).readUInt32BE()}-1`,
    ResponseDescription: "QR Code Successfully Generated.",
    QRCode: PNG,
  });
}
