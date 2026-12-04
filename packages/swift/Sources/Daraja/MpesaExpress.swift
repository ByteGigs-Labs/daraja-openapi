import Foundation

/// STK Push Query's ResultCode while M-PESA is still processing a payment (seen in the sandbox, December 2026).
let stillProcessingResult = 4999

public enum StkStatus: Sendable, Equatable {
    /// The customer hasn't answered yet.
    case pending
    case paid(resultDesc: String)
    case failed(resultCode: Int, resultDesc: String, meaning: String)
}

public enum TransactionType: Sendable {
    case paybill, till
}

extension DarajaClient {
    /// Sends an M-PESA Express (STK Push) prompt to the customer's phone.
    public func stkPush(
        amount: Int,
        phone: String,
        callbackURL: String,
        accountReference: String,
        description: String,
        type: TransactionType = .paybill,
        partyB: String? = nil,
        shortCode: String? = nil,
        passkey: String? = nil
    ) async throws -> Components.Schemas.StkPushResponse {
        let (code, key) = try credentials(shortCode, passkey)
        let msisdn = try DarajaFormat.phone(phone)
        let timestamp = DarajaFormat.timestamp()
        let request = Components.Schemas.StkPushRequest(
            BusinessShortCode: code,
            Password: DarajaFormat.stkPassword(shortCode: code, passkey: key, timestamp: timestamp),
            Timestamp: timestamp,
            TransactionType: type == .till ? .CustomerBuyGoodsOnline : .CustomerPayBillOnline,
            Amount: try DarajaFormat.amount(amount),
            PartyA: msisdn,
            PartyB: try DarajaFormat.shortCode(partyB ?? code, field: "partyB"),
            PhoneNumber: msisdn,
            CallBackURL: try DarajaFormat.url(callbackURL, field: "callbackURL", allowHTTP: allowsHTTPCallbacks),
            AccountReference: try DarajaFormat.text(accountReference, field: "accountReference", max: 12),
            TransactionDesc: try DarajaFormat.text(description, field: "description", max: 13)
        )
        switch try await raw.stkPush(.init(body: .json(request))) {
        case let .ok(ok): return try ok.body.json
        case let .badRequest(error): throw DarajaError.from(status: 400, error)
        case let .unauthorized(error): throw DarajaError.from(status: 401, error)
        case .tooManyRequests: throw DarajaError.rateLimited
        case let .internalServerError(error): throw DarajaError.from(status: 500, error)
        case let .undocumented(status, _): throw DarajaError.undocumented(status)
        }
    }

    /// Reads the result of an STK Push.
    public func stkQuery(
        checkoutRequestID: String,
        shortCode: String? = nil,
        passkey: String? = nil
    ) async throws -> StkStatus {
        let (code, key) = try credentials(shortCode, passkey)
        let timestamp = DarajaFormat.timestamp()
        let request = Components.Schemas.StkPushQueryRequest(
            BusinessShortCode: code,
            Password: DarajaFormat.stkPassword(shortCode: code, passkey: key, timestamp: timestamp),
            Timestamp: timestamp,
            CheckoutRequestID: try DarajaFormat.text(checkoutRequestID, field: "checkoutRequestID", max: 64)
        )
        let body: Components.Schemas.StkPushQueryResponse
        do {
            switch try await raw.stkPushQuery(.init(body: .json(request))) {
            case let .ok(ok): body = try ok.body.json
            case let .badRequest(error): throw DarajaError.from(status: 400, error)
            case let .unauthorized(error): throw DarajaError.from(status: 401, error)
            case .tooManyRequests: throw DarajaError.rateLimited
            case let .internalServerError(error): throw DarajaError.from(status: 500, error)
            case let .undocumented(status, _): throw DarajaError.undocumented(status)
            }
        } catch let error as DarajaError where error.isPending {
            return .pending
        }
        let resultCode = Int(body.ResultCode) ?? -1
        // M-PESA is still processing the payment: not a final answer, keep waiting.
        if resultCode == stillProcessingResult { return .pending }
        if resultCode == 0 { return .paid(resultDesc: body.ResultDesc) }
        return .failed(resultCode: resultCode, resultDesc: body.ResultDesc, meaning: StkResult.meaning(of: resultCode))
    }

    /// Polls ``stkQuery(checkoutRequestID:shortCode:passkey:)`` until the customer answers
    /// or `timeout` passes, backing off when Daraja rate-limits.
    public func waitForStkResult(
        checkoutRequestID: String,
        timeout: Duration = .seconds(90),
        interval: Duration = .seconds(5),
        initialDelay: Duration = .seconds(3),
        shortCode: String? = nil,
        passkey: String? = nil
    ) async throws -> StkStatus {
        let clock = ContinuousClock()
        let deadline = clock.now + timeout
        var wait = max(interval, .seconds(1))
        try await clock.sleep(until: min(clock.now + initialDelay, deadline))
        while true {
            var status = StkStatus.pending
            do {
                status = try await stkQuery(checkoutRequestID: checkoutRequestID, shortCode: shortCode, passkey: passkey)
                wait = max(interval, .seconds(1))
            } catch DarajaError.rateLimited {
                wait = min(.seconds(30), wait * 2)
            }
            if status != .pending || clock.now + wait > deadline { return status }
            try await clock.sleep(for: wait)
        }
    }
}
