import Foundation

/// Where Daraja sends the outcome of an asynchronous request.
public struct ResultURLs: Sendable {
    public var result: String
    /// Where M-PESA reports a request that timed out in its queue.
    public var timeout: String
    public init(result: String, timeout: String) {
        self.result = result
        self.timeout = timeout
    }
}

extension DarajaClient {
    private func urls(_ urls: ResultURLs) throws(DarajaError) -> (result: String, timeout: String) {
        (
            try DarajaFormat.url(urls.result, field: "resultURL", allowHTTP: allowsHTTPCallbacks),
            try DarajaFormat.url(urls.timeout, field: "timeoutURL", allowHTTP: allowsHTTPCallbacks)
        )
    }

    private func remarks(_ value: String) throws(DarajaError) -> String {
        try DarajaFormat.text(value, field: "remarks", max: 100, min: 2)
    }

    /// Registers where M-PESA sends customer payments made to your shortcode.
    public func c2bRegisterURLs(
        confirmationURL: String,
        validationURL: String,
        onValidationTimeout: Components.Schemas.C2bRegisterUrlRequest.ResponseTypePayload = .Completed,
        shortCode: String? = nil
    ) async throws -> Components.Schemas.C2bRegisterUrlResponse {
        let request = Components.Schemas.C2bRegisterUrlRequest(
            ShortCode: try code(shortCode),
            ResponseType: onValidationTimeout,
            ConfirmationURL: try DarajaFormat.url(confirmationURL, field: "confirmationURL", allowHTTP: allowsHTTPCallbacks),
            ValidationURL: try DarajaFormat.url(validationURL, field: "validationURL", allowHTTP: allowsHTTPCallbacks)
        )
        switch try await raw.c2bRegisterUrl(.init(body: .json(request))) {
        case let .ok(ok): return try ok.body.json
        case let .badRequest(error): throw DarajaError.from(status: 400, error)
        case let .unauthorized(error): throw DarajaError.from(status: 401, error)
        case let .internalServerError(error): throw DarajaError.from(status: 500, error)
        case let .undocumented(status, _): throw DarajaError.undocumented(status)
        }
    }

    /// Pays a customer from your B2C shortcode. The outcome arrives at `urls.result`.
    /// Reuse `originatorConversationID` when retrying so you never pay twice.
    public func b2cPayment(
        originatorConversationID: String,
        amount: Int,
        phone: String,
        remarks: String,
        urls: ResultURLs,
        commandID: Components.Schemas.B2cRequest.CommandIDPayload = .BusinessPayment,
        occasion: String? = nil,
        shortCode: String? = nil
    ) async throws -> Components.Schemas.AsyncAccepted {
        let initiator = try requireInitiator()
        let (result, timeout) = try self.urls(urls)
        let request = Components.Schemas.B2cRequest(
            OriginatorConversationID: try DarajaFormat.text(originatorConversationID, field: "originatorConversationID", max: 64),
            InitiatorName: initiator.name,
            SecurityCredential: initiator.securityCredential,
            CommandID: commandID,
            Amount: try DarajaFormat.amount(amount, minimum: 10),
            PartyA: try code(shortCode),
            PartyB: try DarajaFormat.phone(phone),
            Remarks: try self.remarks(remarks),
            QueueTimeOutURL: timeout,
            ResultURL: result,
            Occassion: occasion
        )
        switch try await raw.b2cPayment(.init(body: .json(request))) {
        case let .ok(ok): return try ok.body.json
        case let .badRequest(error): throw DarajaError.from(status: 400, error)
        case let .unauthorized(error): throw DarajaError.from(status: 401, error)
        case let .internalServerError(error): throw DarajaError.from(status: 500, error)
        case let .undocumented(status, _): throw DarajaError.undocumented(status)
        }
    }

    /// Requests your shortcode's balances. Read them with ``AsyncResult/accountBalances``.
    public func accountBalance(remarks: String, urls: ResultURLs, shortCode: String? = nil) async throws
        -> Components.Schemas.AsyncAccepted
    {
        let initiator = try requireInitiator()
        let (result, timeout) = try self.urls(urls)
        let request = Components.Schemas.AccountBalanceRequest(
            Initiator: initiator.name,
            SecurityCredential: initiator.securityCredential,
            CommandID: .AccountBalance,
            PartyA: try code(shortCode),
            IdentifierType: ._4,
            Remarks: try self.remarks(remarks),
            QueueTimeOutURL: timeout,
            ResultURL: result
        )
        switch try await raw.accountBalance(.init(body: .json(request))) {
        case let .ok(ok): return try ok.body.json
        case let .badRequest(error): throw DarajaError.from(status: 400, error)
        case let .unauthorized(error): throw DarajaError.from(status: 401, error)
        case let .internalServerError(error): throw DarajaError.from(status: 500, error)
        case let .undocumented(status, _): throw DarajaError.undocumented(status)
        }
    }

    /// Looks up a transaction by its M-PESA receipt.
    public func transactionStatus(transactionID: String, remarks: String, urls: ResultURLs, shortCode: String? = nil)
        async throws -> Components.Schemas.AsyncAccepted
    {
        let initiator = try requireInitiator()
        let (result, timeout) = try self.urls(urls)
        let request = Components.Schemas.TransactionStatusRequest(
            Initiator: initiator.name,
            SecurityCredential: initiator.securityCredential,
            CommandID: .TransactionStatusQuery,
            TransactionID: try DarajaFormat.text(transactionID, field: "transactionID", max: 20),
            PartyA: try code(shortCode),
            IdentifierType: ._4,
            ResultURL: result,
            QueueTimeOutURL: timeout,
            Remarks: try self.remarks(remarks)
        )
        switch try await raw.transactionStatus(.init(body: .json(request))) {
        case let .ok(ok): return try ok.body.json
        case let .badRequest(error): throw DarajaError.from(status: 400, error)
        case let .unauthorized(error): throw DarajaError.from(status: 401, error)
        case let .internalServerError(error): throw DarajaError.from(status: 500, error)
        case let .undocumented(status, _): throw DarajaError.undocumented(status)
        }
    }

    /// Generates a QR code customers scan in the M-PESA app. Returns the PNG bytes.
    public func dynamicQR(
        merchantName: String,
        reference: String,
        amount: Int,
        code trxCode: Components.Schemas.DynamicQrRequest.TrxCodePayload,
        to cpi: String,
        size: Int = 300
    ) async throws -> Data {
        guard (100...2000).contains(size) else {
            throw DarajaError.invalid(field: "size", reason: "must be between 100 and 2000 pixels")
        }
        let request = Components.Schemas.DynamicQrRequest(
            MerchantName: try DarajaFormat.text(merchantName, field: "merchantName", max: 50),
            RefNo: try DarajaFormat.text(reference, field: "reference", max: 20),
            Amount: try DarajaFormat.amount(amount),
            TrxCode: trxCode,
            CPI: trxCode == .SM ? try DarajaFormat.phone(cpi) : try DarajaFormat.shortCode(cpi, field: "to"),
            Size: String(size)
        )
        let body: Components.Schemas.DynamicQrResponse
        switch try await raw.dynamicQr(.init(body: .json(request))) {
        case let .ok(ok): body = try ok.body.json
        case let .badRequest(error): throw DarajaError.from(status: 400, error)
        case let .unauthorized(error): throw DarajaError.from(status: 401, error)
        case let .internalServerError(error): throw DarajaError.from(status: 500, error)
        case let .undocumented(status, _): throw DarajaError.undocumented(status)
        }
        guard let png = Data(base64Encoded: body.QRCode) else {
            throw DarajaError.api(status: 200, errorCode: nil, message: "QRCode is not base64", requestId: nil)
        }
        return png
    }
}
