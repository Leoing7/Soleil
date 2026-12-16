// swift-tools-version: 6.1
import PackageDescription

let package = Package(
    name: "SSHDeckCore",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [.library(name: "SSHDeckCore", targets: ["SSHDeckCore"])],
    dependencies: [
        .package(path: "../SwiftNIOSSH"),
        .package(url: "https://github.com/apple/swift-nio.git", from: "2.105.2"),
        .package(url: "https://github.com/apple/swift-crypto.git", from: "4.5.2"),
    ],
    targets: [
        .target(name: "OpenSSHBcrypt", exclude: ["LICENSE-Citadel"]),
        .target(name: "SSHDeckCore", dependencies: [
            "OpenSSHBcrypt",
            .product(name: "NIOSSH", package: "SwiftNIOSSH"),
            .product(name: "NIOCore", package: "swift-nio"),
            .product(name: "NIOPosix", package: "swift-nio"),
            .product(name: "CryptoExtras", package: "swift-crypto"),
        ], resources: [.copy("Resources/command-guard.js")]),
        .testTarget(name: "SSHDeckCoreTests", dependencies: ["SSHDeckCore"]),
    ]
)
