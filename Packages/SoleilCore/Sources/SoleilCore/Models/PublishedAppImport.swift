import Foundation

/// Adds published aliases to an existing device using only a selected .rdp file.
public enum PublishedAppImport {
    public enum Failure: Error, Equatable, LocalizedError {
        case addressMissing
        case differentEndpoint
        case aliasMissing
        case invalidApp

        public var errorDescription: String? {
            switch self {
            case .addressMissing: "文件缺少有效的远程电脑地址。"
            case .differentEndpoint: "文件中的地址或端口与这台设备不同。"
            case .aliasMissing: "文件未包含已发布的 RemoteApp 别名（||名称）。"
            case .invalidApp: "这项远程程序的名称或别名有不受支持的字符，或长度超出限制。"
            }
        }
    }

    public static func app(from file: RDPFile, for profile: ConnectionProfile) throws(Failure) -> RemoteApp {
        let value = file.value
        guard let endpoint = file.endpoint(), let requestedHost = DiagnosticEndpoint.normalizedHost(profile.host)
        else { throw .addressMissing }
        guard endpoint.host == requestedHost.lowercased(), endpoint.port == profile.port else { throw .differentEndpoint }

        guard value("remoteapplicationmode", "i").flatMap(Int.init) == 1,
              let alias = value("remoteapplicationprogram", "s"), alias.hasPrefix("||"),
              !alias.dropFirst(2).trimmingCharacters(in: .whitespaces).isEmpty else { throw .aliasMissing }
        let suffix = alias.dropFirst(2)
        guard suffix.rangeOfCharacter(from: CharacterSet(charactersIn: "\\/:*?<>|")) == nil else {
            throw .invalidApp
        }
        let name = value("remoteapplicationname", "s") ?? ""
        let app = RemoteApp(name: name.isEmpty ? String(suffix) : name, program: alias)
        do {
            try app.validate()
        } catch {
            throw .invalidApp
        }
        return app
    }

}

/// Names and IDs printed by Get-StartApps in an ordinary Windows desktop.
/// A Start menu entry says nothing about permission to launch it as RemoteApp.
public enum ManualStartAppList {
    public enum Failure: Error, Equatable, LocalizedError {
        case tooLarge
        case tooMany
        case invalidJSON
        case invalidEntry

        public var errorDescription: String? {
            switch self {
            case .tooLarge: "清单超过 512 KB。"
            case .tooMany: "清单最多可查看 1,000 项。"
            case .invalidJSON: "请粘贴 PowerShell 输出的 JSON 清单。"
            case .invalidEntry: "清单包含空白、过长或跨行的名称或 AppID。"
            }
        }
    }

    private struct Row: Decodable {
        let name: String
        let id: String

        enum CodingKeys: String, CodingKey {
            case name = "Name"
            case id = "AppID"
        }
    }

    public static func parse(_ text: String) throws(Failure) -> [StartApp] {
        guard text.utf8.count <= 512 * 1024 else { throw .tooLarge }
        let input = Data(text.utf8)
        let decoder = JSONDecoder()
        let rows: [Row]
        if let list = try? decoder.decode([Row].self, from: input) {
            rows = list
        } else if let one = try? decoder.decode(Row.self, from: input) {
            rows = [one]
        } else {
            throw .invalidJSON
        }
        guard rows.count <= 1_000 else { throw .tooMany }
        var seen = Set<String>()
        var apps: [StartApp] = []
        for row in rows {
            let name = row.name.trimmingCharacters(in: .whitespaces)
            let id = row.id.trimmingCharacters(in: .whitespaces)
            guard isDisplayText(name, limit: 256), isDisplayText(id, limit: 512) else { throw .invalidEntry }
            if seen.insert(id.lowercased()).inserted { apps.append(StartApp(name: name, appID: id)) }
        }
        return apps.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    private static func isDisplayText(_ value: String, limit: Int) -> Bool {
        !value.isEmpty && value.utf16.count <= limit &&
            value.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil
    }
}
