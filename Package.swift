// swift-tools-version: 6.0
// The Swift SDK lives in packages/swift; this manifest sits at the repository
// root so SwiftPM and Xcode can add the repository by its URL.
import PackageDescription

let package = Package(
    name: "daraja-swift",
    platforms: [.macOS(.v13), .iOS(.v16)],
    products: [
        .library(name: "Daraja", targets: ["Daraja"])
    ],
    dependencies: [
        .package(url: "https://github.com/apple/swift-openapi-generator", from: "1.10.0"),
        .package(url: "https://github.com/apple/swift-openapi-runtime", from: "1.8.0"),
        .package(url: "https://github.com/swift-server/swift-openapi-async-http-client", from: "1.1.0"),
        .package(url: "https://github.com/swift-server/async-http-client", from: "1.24.0"),
        .package(url: "https://github.com/apple/swift-http-types", from: "1.3.0"),
    ],
    targets: [
        .target(
            name: "Daraja",
            dependencies: [
                .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
                .product(name: "OpenAPIAsyncHTTPClient", package: "swift-openapi-async-http-client"),
                .product(name: "AsyncHTTPClient", package: "async-http-client"),
                .product(name: "HTTPTypes", package: "swift-http-types"),
            ],
            path: "packages/swift/Sources/Daraja",
            plugins: [.plugin(name: "OpenAPIGenerator", package: "swift-openapi-generator")]
        ),
        .testTarget(name: "DarajaTests", dependencies: ["Daraja"], path: "packages/swift/Tests/DarajaTests"),
    ]
)
