/// Everything the client throws.
public enum DarajaError: Error, Sendable, Equatable, CustomStringConvertible {
    /// Your input was rejected before anything was sent.
    case invalid(field: String, reason: String)
    /// Daraja answered with an error.
    case api(status: Int, errorCode: String?, message: String, requestId: String?)
    /// Daraja is rate-limiting this app (HTTP 429). Wait, then retry with backoff.
    case rateLimited
    /// The request never got an answer.
    case transport(String)

    /// "The transaction is being processed": the customer hasn't answered the STK prompt yet.
    public var isPending: Bool {
        if case .api(_, "500.001.1001", _, _) = self { return true }
        return false
    }

    /// The Daraja app doesn't include this API product.
    public var isProductMissing: Bool {
        if case let .api(401, _, message, _) = self { return message.lowercased().contains("no apiproduct match") }
        return false
    }

    public var description: String {
        switch self {
        case let .invalid(field, reason): "\(field): \(reason)"
        case let .api(status, code, message, _): "Daraja HTTP \(status)\(code.map { " \($0)" } ?? ""): \(message)"
        case .rateLimited: "Daraja is rate-limiting requests (HTTP 429). Wait, then retry with backoff."
        case let .transport(message): "Could not reach Daraja: \(message)"
        }
    }
}

extension DarajaError {
    static func from(status: Int, _ response: Components.Responses.ErrorResponse) -> DarajaError {
        guard case let .json(body) = response.body else {
            return .api(status: status, errorCode: nil, message: "Daraja returned HTTP \(status)", requestId: nil)
        }
        return .api(status: status, errorCode: body.errorCode, message: body.errorMessage, requestId: body.requestId)
    }

    static func undocumented(_ status: Int) -> DarajaError {
        status == 429
            ? .rateLimited
            : .api(status: status, errorCode: nil, message: "Daraja returned HTTP \(status)", requestId: nil)
    }
}
