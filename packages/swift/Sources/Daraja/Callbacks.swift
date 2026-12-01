import Foundation

/// A value Daraja sends as either a string or a number.
public enum DarajaValue: Sendable, Equatable, Decodable, CustomStringConvertible {
    case string(String)
    case number(Double)

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let number = try? container.decode(Double.self) {
            self = .number(number)
        } else {
            self = .string(try container.decode(String.self))
        }
    }

    public var description: String {
        switch self {
        case let .string(text): text
        case let .number(value):
            value.rounded() == value && abs(value) < 1e15 ? String(Int64(value)) : String(value)
        }
    }

    public var number: Double? {
        switch self {
        case let .number(value): value
        case let .string(text): Double(text)
        }
    }
}

/// The STK Push result Daraja POSTs to your CallBackURL.
/// Callbacks are not signed: confirm with ``DarajaClient/stkQuery(checkoutRequestID:shortCode:passkey:)``
/// before you deliver.
public struct StkResult: Sendable, Equatable {
    public var merchantRequestID: String
    public var checkoutRequestID: String
    public var resultCode: Int
    public var resultDesc: String
    public var paid: Bool { resultCode == 0 }
    public var amount: Double?
    public var receipt: String?
    public var phone: String?
    /// When M-PESA completed the payment.
    public var transactionDate: Date?
    public var meaning: String { StkResult.meaning(of: resultCode) }

    private struct Envelope: Decodable {
        struct Body: Decodable { let stkCallback: Callback }
        struct Callback: Decodable {
            let MerchantRequestID: String
            let CheckoutRequestID: String
            let ResultCode: Int
            let ResultDesc: String
            let CallbackMetadata: Metadata?
        }
        struct Metadata: Decodable { let Item: [Item] }
        struct Item: Decodable {
            let Name: String
            let Value: DarajaValue?
        }
        let Body: Body
    }

    /// Reads a callback body. Throws if it isn't an STK callback.
    public init(json data: Data) throws {
        let callback = try JSONDecoder().decode(Envelope.self, from: data).Body.stkCallback
        var items: [String: DarajaValue] = [:]
        for item in callback.CallbackMetadata?.Item ?? [] {
            if let value = item.Value { items[item.Name] = value }
        }
        merchantRequestID = callback.MerchantRequestID
        checkoutRequestID = callback.CheckoutRequestID
        resultCode = callback.ResultCode
        resultDesc = callback.ResultDesc
        amount = items["Amount"]?.number
        receipt = items["MpesaReceiptNumber"]?.description
        phone = items["PhoneNumber"]?.description
        transactionDate = items["TransactionDate"].flatMap { DarajaFormat.date(fromTimestamp: $0.description) }
    }

    // Kept identical to the TypeScript SDK's STK_RESULT_MEANINGS.
    static let meanings: [Int: String] = [
        0: "Paid",
        1: "The customer's M-PESA balance was too low",
        1001: "The customer already has a payment in progress",
        1019: "The payment prompt expired",
        1025: "Daraja could not send the prompt",
        1032: "The customer cancelled the payment",
        1037: "The customer's phone could not be reached, or they did not respond",
        2001: "The customer entered the wrong PIN",
        9999: "Daraja could not send the prompt",
    ]

    public static func meaning(of code: Int) -> String {
        meanings[code] ?? "Not paid (Daraja result code \(code))"
    }
}

/// The result Daraja POSTs to `ResultURL` for B2C, B2B, reversal, transaction
/// status and account balance requests.
public struct AsyncResult: Sendable, Equatable {
    public var ok: Bool
    public var resultCode: String
    public var resultDesc: String
    public var conversationID: String
    public var originatorConversationID: String
    public var transactionID: String?
    /// `ResultParameters`, flattened, e.g. `params["TransactionAmount"]`.
    public var params: [String: DarajaValue]

    private struct Envelope: Decodable {
        struct Result: Decodable {
            let ResultCode: DarajaValue
            let ResultDesc: String
            let OriginatorConversationID: String
            let ConversationID: String
            let TransactionID: String?
            let ResultParameters: Parameters?
        }
        struct Parameters: Decodable {
            let items: [KeyValue]
            enum CodingKeys: String, CodingKey { case ResultParameter }
            init(from decoder: any Decoder) throws {
                let container = try decoder.container(keyedBy: CodingKeys.self)
                if let list = try? container.decode([KeyValue].self, forKey: .ResultParameter) {
                    items = list
                } else if let one = try? container.decode(KeyValue.self, forKey: .ResultParameter) {
                    items = [one]
                } else {
                    items = []
                }
            }
        }
        struct KeyValue: Decodable {
            let Key: String
            let Value: DarajaValue?
        }
        let Result: Result
    }

    public init(json data: Data) throws {
        let result = try JSONDecoder().decode(Envelope.self, from: data).Result
        resultCode = result.ResultCode.description
        ok = result.ResultCode.number == 0
        resultDesc = result.ResultDesc
        conversationID = result.ConversationID
        originatorConversationID = result.OriginatorConversationID
        transactionID = result.TransactionID.flatMap { $0.isEmpty ? nil : $0 }
        var params: [String: DarajaValue] = [:]
        for item in result.ResultParameters?.items ?? [] {
            if let value = item.Value { params[item.Key] = value }
        }
        self.params = params
    }

    public struct AccountBalance: Sendable, Equatable {
        public var account: String
        public var currency: String
        public var available: Double
        public var reserved: Double
        public var uncleared: Double
        public var locked: Double
    }

    /// The `AccountBalance` parameter, split into accounts.
    public var accountBalances: [AccountBalance] {
        guard case let .string(text)? = params["AccountBalance"] else { return [] }
        return text.split(separator: "&").compactMap { group in
            let parts = group.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
            guard parts.count >= 3 else { return nil }
            func number(_ index: Int) -> Double { index < parts.count ? Double(parts[index]) ?? 0 : 0 }
            return AccountBalance(
                account: parts[0], currency: parts[1], available: number(2),
                reserved: number(3), uncleared: number(4), locked: number(5)
            )
        }
    }
}
