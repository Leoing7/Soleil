// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "SoleilCore",
    defaultLocalization: "zh-Hans",
    platforms: [.macOS(.v15)],
    products: [
        .library(name: "SoleilCore", targets: ["SoleilCore"]),
    ],
    targets: [
        .target(name: "SoleilCore"),
        .testTarget(name: "SoleilCoreTests", dependencies: ["SoleilCore"]),
    ]
)
