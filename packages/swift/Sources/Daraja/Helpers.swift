import Foundation

/// Daraja's formats, in one place.
public enum DarajaFormat {
    private static let eat = TimeZone(secondsFromGMT: 3 * 3600)!

    /// Kenyan time (EAT, UTC+3), `yyyyMMddHHmmss`, whatever the server's time zone.
    public static func timestamp(_ date: Date = Date()) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = eat
        let c = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        return String(
            format: "%04d%02d%02d%02d%02d%02d",
            c.year ?? 0, c.month ?? 0, c.day ?? 0, c.hour ?? 0, c.minute ?? 0, c.second ?? 0
        )
    }

    /// Reads a Daraja timestamp (EAT) back into a `Date`.
    public static func date(fromTimestamp value: String) -> Date? {
        guard value.count == 14, value.allSatisfy(\.isASCII), value.allSatisfy(\.isNumber) else { return nil }
        let digits = Array(value)
        func number(_ from: Int, _ length: Int) -> Int { Int(String(digits[from..<(from + length)]))! }
        var components = DateComponents()
        components.year = number(0, 4)
        components.month = number(4, 2)
        components.day = number(6, 2)
        components.hour = number(8, 2)
        components.minute = number(10, 2)
        components.second = number(12, 2)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = eat
        guard let date = calendar.date(from: components),
              timestamp(date) == value else { return nil }
        return date
    }

    /// Base64 of shortcode + passkey + timestamp, as STK Push and STK Query require.
    public static func stkPassword(shortCode: String, passkey: String, timestamp: String) -> String {
        Data("\(shortCode)\(passkey)\(timestamp)".utf8).base64EncodedString()
    }

    /// Turns the ways Kenyans write a number into `2547XXXXXXXX`:
    /// `0712 345 678`, `+254 712 345 678`, `712345678` and `0112345678` all work.
    public static func phone(_ input: String) throws(DarajaError) -> String {
        let digits = input.filter { !" -().".contains($0) }.trimmingPrefix("+")
        let national: Substring
        if digits.count == 12, digits.hasPrefix("254") {
            national = digits.dropFirst(3)
        } else if digits.count == 10, digits.hasPrefix("0") {
            national = digits.dropFirst(1)
        } else if digits.count == 9 {
            national = Substring(digits)
        } else {
            throw .invalid(field: "phone", reason: "\"\(input)\" is not a Kenyan mobile number")
        }
        guard let first = national.first, first == "7" || first == "1",
              national.allSatisfy({ $0.isASCII && $0.isNumber }) else {
            throw .invalid(field: "phone", reason: "\"\(input)\" is not a Kenyan mobile number")
        }
        return "254" + national
    }

    static func shortCode(_ value: String, field: String = "shortCode") throws(DarajaError) -> String {
        let text = value.trimmingCharacters(in: .whitespaces)
        guard (5...7).contains(text.count), text.allSatisfy({ $0.isASCII && $0.isNumber }) else {
            throw .invalid(field: field, reason: "must be a 5–7 digit paybill or till number")
        }
        return text
    }

    static func text(_ value: String, field: String, max: Int, min: Int = 1) throws(DarajaError) -> String {
        let text = value.trimmingCharacters(in: .whitespaces)
        guard text.count >= min else { throw .invalid(field: field, reason: "must be at least \(min) characters") }
        guard text.count <= max else { throw .invalid(field: field, reason: "must be at most \(max) characters") }
        return text
    }

    static func amount(_ value: Int, minimum: Int = 1) throws(DarajaError) -> Int {
        guard value >= minimum else {
            throw .invalid(field: "amount", reason: "must be a whole number of shillings, at least \(minimum)")
        }
        return value
    }

    static let localHosts: Set<String> = ["localhost", "127.0.0.1", "::1", "[::1]"]

    /// Your consumer secret travels to this URL, so it must be https, except for a
    /// mock on this machine. No credentials, query or fragment.
    static func baseURL(_ url: URL) throws(DarajaError) -> URL {
        guard let scheme = url.scheme?.lowercased(), let host = url.host, !host.isEmpty else {
            throw .invalid(field: "baseURL", reason: "must be a full URL")
        }
        guard scheme == "https" || (scheme == "http" && localHosts.contains(host)) else {
            throw .invalid(field: "baseURL", reason: "must use https:// (http is allowed only for localhost)")
        }
        guard url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else {
            throw .invalid(field: "baseURL", reason: "must not contain credentials, a query or a fragment")
        }
        var text = url.absoluteString
        while text.hasSuffix("/") { text.removeLast() }
        guard let trimmed = URL(string: text) else { throw .invalid(field: "baseURL", reason: "must be a full URL") }
        return trimmed
    }

    static func url(_ value: String, field: String, allowHTTP: Bool) throws(DarajaError) -> String {
        guard let url = URL(string: value), let scheme = url.scheme?.lowercased(), url.host != nil else {
            throw .invalid(field: field, reason: "must be a full URL")
        }
        guard scheme == "https" || (allowHTTP && scheme == "http") else {
            throw .invalid(field: field, reason: "must use https://")
        }
        return value
    }
}
