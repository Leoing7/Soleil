import Foundation

public enum EngineSource: String, Codable, CaseIterable, Sendable {
    /// `Soleil.app/Contents/Helpers/SoleilSession.app` (built from feat/soleil-helper).
    case bundled
    /// Homebrew's `sdl-freerdp`, for A/B comparisons. No Soleil events.
    case homebrew
    /// Any other FreeRDP SDL3 client binary.
    case custom

    public var title: String {
        switch self {
        case .bundled: return "内置引擎"
        case .homebrew: return "Homebrew sdl-freerdp"
        case .custom: return "自定义路径"
        }
    }
}

public enum EngineLocatorError: Error, Equatable, LocalizedError {
    case bundledMissing(path: String)
    case homebrewMissing
    case customEmpty
    case customMissing(path: String)

    public var errorDescription: String? {
        switch self {
        case .bundledMissing(let path):
            return "内置引擎不存在（\(path)）。开发构建请先运行 scripts/build_freerdp.sh，或在设置里改用 Homebrew 引擎。"
        case .homebrewMissing:
            return "没有找到 Homebrew 的 sdl-freerdp（brew install freerdp）。"
        case .customEmpty:
            return "请在设置里填写自定义引擎路径。"
        case .customMissing(let path):
            return "自定义引擎不存在或不可执行：\(path)"
        }
    }
}

/// Finds the engine executable for the selected source.
public struct EngineLocator: Sendable {
    public static let helperAppName = "SoleilSession.app"
    public static let helperExecutableName = "sdl3-freerdp"
    public static let homebrewCandidates = [
        "/opt/homebrew/bin/sdl-freerdp",
        "/opt/homebrew/bin/sdl3-freerdp",
        "/usr/local/bin/sdl-freerdp",
    ]

    public let appBundleURL: URL
    private let isExecutable: @Sendable (String) -> Bool

    public init(appBundleURL: URL,
                isExecutable: @escaping @Sendable (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }) {
        self.appBundleURL = appBundleURL
        self.isExecutable = isExecutable
    }

    public var bundledExecutableURL: URL {
        appBundleURL
            .appendingPathComponent("Contents/Helpers", isDirectory: true)
            .appendingPathComponent(Self.helperAppName, isDirectory: true)
            .appendingPathComponent("Contents/MacOS", isDirectory: true)
            .appendingPathComponent(Self.helperExecutableName)
    }

    public func resolve(source: EngineSource, customPath: String = "") -> Result<URL, EngineLocatorError> {
        switch source {
        case .bundled:
            let url = bundledExecutableURL
            return isExecutable(url.path) ? .success(url) : .failure(.bundledMissing(path: url.path))
        case .homebrew:
            if let path = Self.homebrewCandidates.first(where: isExecutable) {
                return .success(URL(fileURLWithPath: path))
            }
            return .failure(.homebrewMissing)
        case .custom:
            let path = (customPath as NSString).expandingTildeInPath.trimmingCharacters(in: .whitespaces)
            guard !path.isEmpty else { return .failure(.customEmpty) }
            return isExecutable(path) ? .success(URL(fileURLWithPath: path)) : .failure(.customMissing(path: path))
        }
    }
}

/// Session log files under `~/Library/Logs/Soleil`.
public enum SessionLogs {
    public static var directory: URL {
        FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask).first!
            .appendingPathComponent("Logs/Soleil", isDirectory: true)
    }

    public static func newLogFileURL(profileName: String, date: Date = Date(), in directory: URL = directory) -> URL {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        let safeName = profileName.unicodeScalars
            .map { CharacterSet.alphanumerics.contains($0) || $0 == "-" || $0 == "_" ? String($0) : "_" }
            .joined()
            .prefix(40)
        return directory.appendingPathComponent("\(formatter.string(from: date))-\(UUID().uuidString)-\(safeName.isEmpty ? "session" : String(safeName)).log")
    }

    /// Deletes the oldest log files, keeping `keeping` most recent ones.
    public static func prune(keeping: Int = 50, in directory: URL = directory) {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey])
            .filter({ $0.pathExtension == "log" && !$0.lastPathComponent.hasSuffix(".tunnel.log") }) else { return }
        let sorted = files.sorted {
            let a = (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let b = (try? $1.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return a > b
        }
        for file in sorted.dropFirst(keeping) {
            try? fm.removeItem(at: file)
            try? fm.removeItem(at: file.deletingPathExtension().appendingPathExtension("tunnel.log"))
        }
    }
}
