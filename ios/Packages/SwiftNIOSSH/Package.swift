// swift-tools-version: 6.1
import PackageDescription

let package = Package(
    name: "swift-nio-ssh",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [.library(name: "NIOSSH", targets: ["NIOSSH"])],
    dependencies: [
        .package(url: "https://github.com/apple/swift-nio.git", from: "2.105.2"),
        .package(url: "https://github.com/apple/swift-crypto.git", from: "4.5.2"),
        .package(url: "https://github.com/apple/swift-atomics.git", from: "1.3.1"),
    ],
    targets: [
        .target(name: "NIOSSH", dependencies: [
            .product(name: "NIOCore", package: "swift-nio"),
            .product(name: "NIOConcurrencyHelpers", package: "swift-nio"),
            .product(name: "NIOFoundationCompat", package: "swift-nio"),
            .product(name: "Crypto", package: "swift-crypto"),
            .product(name: "CryptoExtras", package: "swift-crypto"),
            .product(name: "Atomics", package: "swift-atomics"),
        ]),
    ]
)
