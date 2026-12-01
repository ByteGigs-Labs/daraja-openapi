import Foundation
import Testing
@testable import Daraja

@Suite struct FormatTests {
    @Test func timestampIsKenyanTime() {
        // 2026-11-30 07:10:00 UTC is 10:10:00 in Nairobi.
        let date = Date(timeIntervalSince1970: 1_796_022_600)
        #expect(DarajaFormat.timestamp(date) == "20261130101000")
        #expect(DarajaFormat.date(fromTimestamp: "20261130101000") == date)
        #expect(DarajaFormat.date(fromTimestamp: "20261332101000") == nil)
        #expect(DarajaFormat.date(fromTimestamp: "2026") == nil)
    }

    @Test func stkPasswordMatchesTheSandboxExample() {
        let password = DarajaFormat.stkPassword(
            shortCode: "174379",
            passkey: "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919",
            timestamp: "20261130101000"
        )
        #expect(password == "MTc0Mzc5YmZiMjc5ZjlhYTliZGJjZjE1OGU5N2RkNzFhNDY3Y2QyZTBjODkzMDU5YjEwZjc4ZTZiNzJhZGExZWQyYzkxOTIwMjYxMTMwMTAxMDAw")
    }

    @Test(arguments: ["0712 345 678", "+254 712 345 678", "712345678", "254712345678", "(0712) 345-678"])
    func phonesNormalise(_ input: String) throws {
        #expect(try DarajaFormat.phone(input) == "254712345678")
    }

    @Test func newPrefixesWork() throws {
        #expect(try DarajaFormat.phone("0112345678") == "254112345678")
    }

    @Test(arguments: ["0812345678", "12345", "07123456789", "254812345678", "07١٢345678", ""])
    func badPhonesAreRejected(_ input: String) {
        #expect(throws: DarajaError.self) { try DarajaFormat.phone(input) }
    }

    @Test func urlsMustBeHTTPS() throws {
        #expect(throws: DarajaError.self) { try DarajaFormat.url("http://example.com", field: "u", allowHTTP: false) }
        #expect(throws: DarajaError.self) { try DarajaFormat.url("not a url", field: "u", allowHTTP: false) }
        #expect(try DarajaFormat.url("http://127.0.0.1:9/cb", field: "u", allowHTTP: true) == "http://127.0.0.1:9/cb")
    }

    @Test func errorsKnowWhatTheyMean() {
        #expect(DarajaError.api(status: 500, errorCode: "500.001.1001", message: "processing", requestId: nil).isPending)
        #expect(DarajaError.api(status: 401, errorCode: "401", message: "Invalid API call as no apiproduct match found", requestId: nil).isProductMissing)
        #expect(!DarajaError.rateLimited.isPending)
    }
}

@Suite struct HardeningTests {
    @Test func baseURLMustBeHTTPSExceptLocally() throws {
        #expect(throws: DarajaError.self) {
            try DarajaClient(consumerKey: "k", consumerSecret: "s", baseURL: URL(string: "http://evil.example")!)
        }
        #expect(throws: DarajaError.self) {
            try DarajaClient(consumerKey: "k", consumerSecret: "s", baseURL: URL(string: "https://u:p@sandbox.safaricom.co.ke")!)
        }
        let local = try DarajaClient(consumerKey: "k", consumerSecret: "s", baseURL: URL(string: "http://127.0.0.1:4010///")!)
        #expect(local.baseURL.absoluteString == "http://127.0.0.1:4010")
    }

    @Test func secretsNeverAppearWhenLogged() throws {
        let client = try DarajaClient(consumerKey: "k", consumerSecret: "TOP-SECRET", passkey: "PASSKEY-SECRET")
        var dumped = ""
        dump(client, to: &dumped)
        for text in [dumped, String(describing: client), String(reflecting: client)] {
            #expect(!text.contains("TOP-SECRET") && !text.contains("PASSKEY-SECRET"))
        }
    }
}

@Suite struct CallbackTests {
    @Test func paidCallback() throws {
        let json = """
        {"Body":{"stkCallback":{"MerchantRequestID":"29115-34620561-1","CheckoutRequestID":"ws_CO_1",
        "ResultCode":0,"ResultDesc":"The service request is processed successfully.",
        "CallbackMetadata":{"Item":[{"Name":"Amount","Value":1},{"Name":"MpesaReceiptNumber","Value":"TKU3XXXXXX"},
        {"Name":"Balance"},{"Name":"TransactionDate","Value":20261130101012},{"Name":"PhoneNumber","Value":254708374149}]}}}}
        """
        let result = try StkResult(json: Data(json.utf8))
        #expect(result.paid)
        #expect(result.amount == 1)
        #expect(result.receipt == "TKU3XXXXXX")
        #expect(result.phone == "254708374149")
        #expect(result.transactionDate.map(DarajaFormat.timestamp) == "20261130101012")
    }

    @Test func cancelledCallback() throws {
        let json = #"{"Body":{"stkCallback":{"MerchantRequestID":"m","CheckoutRequestID":"c","ResultCode":1032,"ResultDesc":"Request cancelled by user"}}}"#
        let result = try StkResult(json: Data(json.utf8))
        #expect(!result.paid)
        #expect(result.meaning == "The customer cancelled the payment")
        #expect(result.receipt == nil)
    }

    @Test func asyncResultWithOneParameterAndBalances() throws {
        let json = """
        {"Result":{"ResultType":0,"ResultCode":"0","ResultDesc":"ok","OriginatorConversationID":"o","ConversationID":"c",
        "TransactionID":"","ResultParameters":{"ResultParameter":{"Key":"AccountBalance",
        "Value":"Working Account|KES|46713.00|46713.00|0.00|0.00&Charges Paid Account|KES|-220.00|-220.00|0.00|0.00"}}}}
        """
        let result = try AsyncResult(json: Data(json.utf8))
        #expect(result.ok)
        #expect(result.transactionID == nil)
        #expect(result.accountBalances.count == 2)
        #expect(result.accountBalances.last?.available == -220)
    }

    @Test func notACallback() {
        #expect(throws: (any Error).self) { try StkResult(json: Data(#"{"hello":"world"}"#.utf8)) }
    }
}
