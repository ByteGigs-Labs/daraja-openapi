import Foundation
import Testing
@testable import Daraja

/// Runs against @bytegigs/daraja-mock when DARAJA_MOCK_URL is set (CI starts it).
private let mockURL = ProcessInfo.processInfo.environment["DARAJA_MOCK_URL"].flatMap(URL.init(string:))

@Suite(.enabled(if: mockURL != nil, "Set DARAJA_MOCK_URL to run against the mock"))
struct MockTests {
    let daraja = try! DarajaClient(
        consumerKey: "mock-consumer-key",
        consumerSecret: "mock-consumer-secret",
        baseURL: mockURL ?? URL(string: "http://127.0.0.1:1")!,
        shortCode: "174379",
        passkey: "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919",
        initiator: .init(name: "testapi", securityCredential: Data(repeating: 7, count: 256).base64EncodedString())
    )
    let urls = ResultURLs(result: "http://127.0.0.1:9/result", timeout: "http://127.0.0.1:9/timeout")

    @Test func tokensAreCachedAndShared() async throws {
        async let first = daraja.accessToken()
        async let second = daraja.accessToken()
        let (a, b) = try await (first, second)
        #expect(a == b)
        #expect(try await daraja.accessToken() == a)
    }

    @Test func wrongCredentialsAreRejected() async throws {
        let wrong = try DarajaClient(consumerKey: "nope", consumerSecret: "nope", baseURL: daraja.baseURL)
        await #expect(throws: DarajaError.self) { try await wrong.accessToken() }
    }

    @Test func resultCode4999IsStillProcessing() async throws {
        let push = try await daraja.stkPush(
            amount: 10, phone: "254700000006", callbackURL: "http://127.0.0.1:9/cb",
            accountReference: "INV-6", description: "Processing"
        )
        #expect(try await daraja.stkQuery(checkoutRequestID: push.CheckoutRequestID) == .pending)
        let status = try await daraja.waitForStkResult(
            checkoutRequestID: push.CheckoutRequestID, timeout: .seconds(20), interval: .seconds(1), initialDelay: .milliseconds(200)
        )
        #expect(status == .paid(resultDesc: "The service request is processed successfully."))
    }

    @Test func paidStkPush() async throws {
        let push = try await daraja.stkPush(
            amount: 10, phone: "0708 374 149", callbackURL: "http://127.0.0.1:9/cb",
            accountReference: "INV-1", description: "Swift test"
        )
        #expect(push.ResponseCode == "0")
        let status = try await daraja.waitForStkResult(
            checkoutRequestID: push.CheckoutRequestID, timeout: .seconds(20), interval: .seconds(1), initialDelay: .milliseconds(200)
        )
        #expect(status == .paid(resultDesc: "The service request is processed successfully."))
    }

    @Test func cancelledStkPush() async throws {
        let push = try await daraja.stkPush(
            amount: 10, phone: "254700000001", callbackURL: "http://127.0.0.1:9/cb",
            accountReference: "INV-2", description: "Swift test"
        )
        let status = try await daraja.waitForStkResult(
            checkoutRequestID: push.CheckoutRequestID, timeout: .seconds(20), interval: .seconds(1), initialDelay: .milliseconds(200)
        )
        guard case let .failed(code, _, meaning) = status else {
            Issue.record("expected a failure, got \(status)")
            return
        }
        #expect(code == 1032)
        #expect(meaning == "The customer cancelled the payment")
    }

    @Test func badInputNeverLeaves() async {
        await #expect(throws: DarajaError.invalid(field: "description", reason: "must be at most 13 characters")) {
            try await daraja.stkPush(
                amount: 10, phone: "0708374149", callbackURL: "https://example.com/cb",
                accountReference: "INV-1", description: "far too long a description"
            )
        }
    }

    @Test func initiatorAPIsAreAccepted() async throws {
        let payout = try await daraja.b2cPayment(
            originatorConversationID: "swift-refund-1", amount: 100, phone: "0708374149",
            remarks: "Refund", urls: urls, shortCode: "600996"
        )
        #expect(payout.ResponseCode == "0")
        #expect(payout.OriginatorConversationID == "swift-refund-1")
        #expect(try await daraja.accountBalance(remarks: "Balance", urls: urls, shortCode: "600996").ResponseCode == "0")
        #expect(try await daraja.transactionStatus(transactionID: "TKU3XXXXXX", remarks: "Check", urls: urls).ResponseCode == "0")
        let registered = try await daraja.c2bRegisterURLs(
            confirmationURL: "http://127.0.0.1:9/c2b/confirm", validationURL: "http://127.0.0.1:9/c2b/validate", shortCode: "600996"
        )
        #expect(registered.ResponseCode == "0")
    }

    @Test func dynamicQRIsAPNG() async throws {
        let png = try await daraja.dynamicQR(merchantName: "Mama Mboga", reference: "INV-1", amount: 250, code: .BG, to: "174379")
        #expect(png.prefix(4) == Data([0x89, 0x50, 0x4E, 0x47]))
    }
}
