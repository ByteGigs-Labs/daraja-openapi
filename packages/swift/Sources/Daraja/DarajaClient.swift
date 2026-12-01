import AsyncHTTPClient
import Foundation
import OpenAPIAsyncHTTPClient
import OpenAPIRuntime

/// One process-wide HTTP client that never follows redirects: Daraja doesn't
/// redirect, and following one would forward the bearer token or Basic
/// credentials. Static, so it is never deallocated without a shutdown.
enum DarajaHTTP {
    static let client = HTTPClient(
        eventLoopGroupProvider: .singleton,
        configuration: HTTPClient.Configuration(redirectConfiguration: .disallow)
    )

    static func transport() -> any ClientTransport {
        AsyncHTTPClientTransport(configuration: .init(client: client))
    }
}

/// A typed Daraja client. Requests and responses are generated from the
/// OpenAPI spec by swift-openapi-generator and sent with AsyncHTTPClient; this
/// layer adds what a spec can't express: token caching, the STK password, EAT
/// timestamps, phone formats and pending STK results.
///
/// STK Push and payouts are never retried automatically: a retry could prompt
/// or pay a customer twice.
public final class DarajaClient: Sendable {
    public enum Environment: Sendable {
        case sandbox, production
        public var url: URL {
            switch self {
            case .sandbox: URL(string: "https://sandbox.safaricom.co.ke")!
            case .production: URL(string: "https://api.safaricom.co.ke")!
            }
        }
    }

    /// For B2C, B2B, reversal, transaction status and account balance.
    public struct Initiator: Sendable {
        public var name: String
        /// The initiator password encrypted with Safaricom's certificate (RSA, PKCS #1 v1.5), base64.
        /// Make it once with:
        /// `printf %s "$PASSWORD" | openssl pkeyutl -encrypt -certin -inkey SandboxCertificate.cer -pkeyopt rsa_padding_mode:pkcs1 | base64 -w0`
        public var securityCredential: String
        public init(name: String, securityCredential: String) {
            self.name = name
            self.securityCredential = securityCredential
        }
    }

    /// The generated client, for anything this wrapper doesn't cover.
    public let raw: Client
    public let baseURL: URL
    let shortCode: String?
    let passkey: String?
    let initiator: Initiator?
    private let tokens = TokenCache()
    private let tokenClient: Client

    public init(
        consumerKey: String,
        consumerSecret: String,
        environment: Environment = .sandbox,
        baseURL: URL? = nil,
        shortCode: String? = nil,
        passkey: String? = nil,
        initiator: Initiator? = nil,
        transport: (any ClientTransport)? = nil
    ) throws(DarajaError) {
        let url = try DarajaFormat.baseURL(baseURL ?? environment.url)
        self.baseURL = url
        self.shortCode = shortCode
        self.passkey = passkey
        self.initiator = initiator
        let basic = Data("\(consumerKey):\(consumerSecret)".utf8).base64EncodedString()
        let tokens = self.tokens
        // Only ever sends Basic auth, to the token endpoint.
        let tokenClient = Client(
            serverURL: url,
            transport: transport ?? DarajaHTTP.transport(),
            middlewares: [AuthMiddleware(basic: basic, bearer: { "" }, onUnauthorized: {})]
        )
        self.tokenClient = tokenClient
        self.raw = Client(
            serverURL: url,
            transport: transport ?? DarajaHTTP.transport(),
            middlewares: [
                AuthMiddleware(
                    basic: basic,
                    bearer: { try await tokens.get { try await DarajaClient.fetchToken(tokenClient) } },
                    onUnauthorized: { await tokens.clear() }
                )
            ]
        )
    }

    private static func fetchToken(_ client: Client) async throws -> (String, TimeInterval) {
        let output = try await client.generateAccessToken(.init(query: .init(grant_type: .client_credentials)))
        switch output {
        case let .ok(ok):
            let body = try ok.body.json
            guard let seconds = TimeInterval(body.expires_in) else {
                throw DarajaError.api(status: 200, errorCode: nil, message: "Unreadable access token", requestId: nil)
            }
            return (body.access_token, seconds)
        case let .badRequest(error): throw DarajaError.from(status: 400, error)
        case let .unauthorized(error): throw DarajaError.from(status: 401, error)
        case let .undocumented(status, _): throw DarajaError.undocumented(status)
        }
    }

    /// A cached access token. Mostly useful to check your credentials.
    public func accessToken() async throws -> String {
        let client = tokenClient
        return try await tokens.get { try await DarajaClient.fetchToken(client) }
    }

    var allowsHTTPCallbacks: Bool {
        DarajaFormat.localHosts.contains(baseURL.host ?? "")
    }

    func credentials(_ shortCode: String?, _ passkey: String?) throws(DarajaError) -> (String, String) {
        let code = try DarajaFormat.shortCode(shortCode ?? self.shortCode ?? "")
        guard let key = passkey ?? self.passkey, !key.isEmpty else {
            throw .invalid(field: "passkey", reason: "is required (set it on the client or per call)")
        }
        return (code, key)
    }

    func code(_ shortCode: String?) throws(DarajaError) -> String {
        try DarajaFormat.shortCode(shortCode ?? self.shortCode ?? "")
    }

    func requireInitiator() throws(DarajaError) -> Initiator {
        guard let initiator, !initiator.name.isEmpty, !initiator.securityCredential.isEmpty else {
            throw .invalid(field: "initiator", reason: "is required for this API (name and security credential)")
        }
        return initiator
    }
}

// Never print credentials: print(), dump() and debugger views see only these.
extension DarajaClient: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    public var description: String { "DarajaClient(\(baseURL.absoluteString))" }
    public var debugDescription: String { description }
    public var customMirror: Mirror {
        Mirror(self, children: ["baseURL": baseURL, "shortCode": shortCode as Any], displayStyle: .class)
    }
}
