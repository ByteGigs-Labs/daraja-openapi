import Foundation
import HTTPTypes
import OpenAPIRuntime

/// Caches the access token and refreshes it a minute before it expires.
/// Concurrent callers share a single token request.
actor TokenCache {
    private var token: (value: String, expiresAt: Date)?
    private var inFlight: Task<String, any Error>?

    func get(_ fetch: @escaping @Sendable () async throws -> (String, TimeInterval)) async throws -> String {
        if let token, token.expiresAt.timeIntervalSinceNow > 60 { return token.value }
        if let inFlight { return try await inFlight.value }
        let task = Task { () async throws -> String in
            let (value, lifetime) = try await fetch()
            self.store(value, lifetime)
            return value
        }
        inFlight = task
        defer { inFlight = nil }
        return try await task.value
    }

    func clear() { token = nil }

    private func store(_ value: String, _ lifetime: TimeInterval) {
        token = (value, Date().addingTimeInterval(lifetime))
    }
}

/// Adds Basic auth to the token request and a cached Bearer token to everything else.
struct AuthMiddleware: ClientMiddleware {
    let basic: String
    let bearer: @Sendable () async throws -> String
    let onUnauthorized: @Sendable () async -> Void

    func intercept(
        _ request: HTTPRequest,
        body: HTTPBody?,
        baseURL: URL,
        operationID: String,
        next: @Sendable (HTTPRequest, HTTPBody?, URL) async throws -> (HTTPResponse, HTTPBody?)
    ) async throws -> (HTTPResponse, HTTPBody?) {
        var request = request
        if operationID == "generateAccessToken" {
            request.headerFields[.authorization] = "Basic \(basic)"
            return try await next(request, body, baseURL)
        }
        request.headerFields[.authorization] = "Bearer \(try await bearer())"
        let (response, responseBody) = try await next(request, body, baseURL)
        if response.status.code == 401 { await onUnauthorized() }
        return (response, responseBody)
    }
}
