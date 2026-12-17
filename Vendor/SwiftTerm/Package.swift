// swift-tools-version:6.0
// SwiftTerm v1.99.6 (MIT, https://github.com/migueldeicaza/SwiftTerm, commit 2ac12e98),
// vendored for Soleil's terminal: macOS sources only. Generated/ holds the build plugin's
// output from that tag, so no plugin or network is needed. See README.md.
import PackageDescription

let package = Package(
    name: "SwiftTerm",
    platforms: [.macOS(.v15)],
    products: [.library(name: "SwiftTerm", targets: ["SwiftTerm"])],
    targets: [
        .target(name: "SwiftTerm", path: "Sources/SwiftTerm",
                exclude: ["Mac/README.md", "Apple/Metal/Shaders.metal"]),
    ],
    swiftLanguageModes: [.v6]
)
