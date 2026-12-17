import Foundation

/// The operating system on a connection's SSH server.
public enum RemoteSystem: String, Codable, CaseIterable, Hashable, Sendable {
    case macOS, linux, windows

    public var title: String {
        switch self {
        case .macOS: return "macOS"
        case .linux: return "Linux"
        case .windows: return "Windows"
        }
    }

    /// From `uname -s`; Windows has no `uname`, so it is never matched here.
    public init?(uname output: String) {
        switch output.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "Darwin": self = .macOS
        case "Linux": self = .linux
        default: return nil
        }
    }

    /// An icon id from the app's device catalog that fits this system and model name.
    public func suggestedIconID(modelName: String?) -> String {
        let model = (modelName ?? "").lowercased()
        switch self {
        case .macOS:
            if model.contains("mac mini") || model.hasPrefix("macmini") { return "macmini" }
            if model.contains("mac studio") { return "macstudio" }
            if model.contains("macbook") { return "laptop" }
            return "desktop"
        case .windows:
            return model.contains("virtual") ? "cloud" : "pc"
        case .linux:
            return "server"
        }
    }
}

/// How Soleil restarts the remote desktop service on the SSH server (rescue).
public struct RDPServiceRestart: Codable, Hashable, Sendable {
    public enum Method: String, Codable, CaseIterable, Sendable {
        /// Find the service from what runs on the server (see `RDPServiceRescue`).
        case automatic
        /// `launchctl kickstart -k gui/<uid>/<label>` (macOS).
        case launchAgent
        /// Quit the app, then `open` it again (macOS).
        case application
        /// A command the user wrote, run as is through `/bin/sh -c`.
        case custom

        public var title: String {
            switch self {
            case .automatic: return "自动识别"
            case .launchAgent: return "LaunchAgent 标签"
            case .application: return "App"
            case .custom: return "自定义命令"
            }
        }
    }

    public var method: Method
    public var launchAgentLabel: String
    /// App name (`ProRDP`) or full path of the `.app`.
    public var application: String
    public var customCommand: String

    public init(method: Method = .automatic, launchAgentLabel: String = "", application: String = "",
                customCommand: String = "") {
        self.method = method
        self.launchAgentLabel = launchAgentLabel
        self.application = application
        self.customCommand = customCommand
    }

    enum CodingKeys: String, CodingKey { case method, launchAgentLabel, application, customCommand }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.init(method: (try? values.decodeIfPresent(Method.self, forKey: .method)) ?? .automatic,
                  launchAgentLabel: try values.decodeIfPresent(String.self, forKey: .launchAgentLabel) ?? "",
                  application: try values.decodeIfPresent(String.self, forKey: .application) ?? "",
                  customCommand: try values.decodeIfPresent(String.self, forKey: .customCommand) ?? "")
    }

    var trimmedLabel: String { launchAgentLabel.trimmingCharacters(in: .whitespaces) }
    var trimmedApplication: String { application.trimmingCharacters(in: .whitespaces) }
    var trimmedCommand: String { customCommand.trimmingCharacters(in: .whitespaces) }

    /// Reverse-DNS style launchd labels only: letters, digits, `.`, `_`, `-`.
    static func isValidLabel(_ label: String) -> Bool {
        !label.isEmpty && label.utf8.count <= 200 && label.unicodeScalars.allSatisfy {
            CharacterSet.alphanumerics.contains($0) && $0.isASCII || "._-".unicodeScalars.contains($0)
        }
    }

    func validationIssues() -> [ValidationIssue] {
        switch method {
        case .automatic:
            return []
        case .launchAgent:
            return Self.isValidLabel(trimmedLabel) ? [] : [.invalidRemoteSetting("LaunchAgent 标签只能包含英文字母、数字、点、下划线和连字符")]
        case .application:
            if trimmedApplication.isEmpty { return [.invalidRemoteSetting("请填写远程桌面 App 的名称或路径")] }
            return trimmedApplication.containsControlCharacter
                ? [.invalidRemoteSetting("App 名称不能包含换行或控制字符")] : []
        case .custom:
            if trimmedCommand.isEmpty { return [.invalidRemoteSetting("请填写重启远程桌面服务的命令")] }
            return trimmedCommand.containsControlCharacter
                ? [.invalidRemoteSetting("重启命令只能写一行")] : []
        }
    }
}

/// Remote management settings of a connection (host info, power, rescue, keep awake).
public struct RemoteManagementOptions: Codable, Hashable, Sendable {
    public enum ServiceOnSSHServer: String, Codable, Hashable, CaseIterable, Sendable {
        case automatic, yes, no

        public var title: String {
            switch self {
            case .automatic: "自动"
            case .yes: "是"
            case .no: "否"
            }
        }
    }

    /// Chosen in the editor; nil follows `detectedSystem`.
    public var system: RemoteSystem?
    /// What the last host-info check found on the SSH server named in `detectedFor`.
    public var detectedSystem: RemoteSystem?
    /// `SSHTunnelOptions.summary` the detection belongs to; another server makes it stale.
    public var detectedFor: String
    public var serviceRestart: RDPServiceRestart
    /// Keep the SSH server awake while a session runs (macOS `caffeinate`, Linux `systemd-inhibit`).
    public var preventRemoteSleep: Bool
    public var serviceOnSSHServer: ServiceOnSSHServer

    public init(system: RemoteSystem? = nil, detectedSystem: RemoteSystem? = nil, detectedFor: String = "",
                serviceRestart: RDPServiceRestart = RDPServiceRestart(), preventRemoteSleep: Bool = false,
                serviceOnSSHServer: ServiceOnSSHServer = .automatic) {
        self.system = system
        self.detectedSystem = detectedSystem
        self.detectedFor = detectedFor
        self.serviceRestart = serviceRestart
        self.preventRemoteSleep = preventRemoteSleep
        self.serviceOnSSHServer = serviceOnSSHServer
    }

    enum CodingKeys: String, CodingKey { case system, detectedSystem, detectedFor, serviceRestart, preventRemoteSleep, serviceOnSSHServer }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.init(system: try? values.decodeIfPresent(RemoteSystem.self, forKey: .system),
                  detectedSystem: try? values.decodeIfPresent(RemoteSystem.self, forKey: .detectedSystem),
                  detectedFor: try values.decodeIfPresent(String.self, forKey: .detectedFor) ?? "",
                  serviceRestart: try values.decodeIfPresent(RDPServiceRestart.self, forKey: .serviceRestart)
                    ?? RDPServiceRestart(),
                  preventRemoteSleep: try values.decodeIfPresent(Bool.self, forKey: .preventRemoteSleep) ?? false,
                  serviceOnSSHServer: (try? values.decodeIfPresent(ServiceOnSSHServer.self, forKey: .serviceOnSSHServer))
                    ?? .automatic)
    }

    func validationIssues() -> [ValidationIssue] { serviceRestart.validationIssues() }
}

extension ConnectionProfile {
    /// The SSH server's system: chosen in the editor, else detected for the current server.
    public var remoteSystem: RemoteSystem? {
        if let chosen = remote.system { return chosen }
        guard !remote.detectedFor.isEmpty, remote.detectedFor == tunnel.summary else { return nil }
        return remote.detectedSystem
    }

    /// Whether ⌘C, ⌘V … go to the server as Ctrl+C, Ctrl+V …, which is what a Windows server
    /// needs. A Mac server gets every key where it sits: ⌘ as ⌘ (the Win key), ⌥ as ⌥ (Alt).
    public var translatesMacShortcuts: Bool {
        experience.macShortcuts && remoteSystem != .macOS
    }

    /// Records what host info found, for the SSH server it was read from.
    public mutating func recordDetectedSystem(_ system: RemoteSystem, for server: String) {
        remote.detectedSystem = system
        remote.detectedFor = server
    }
}

extension String {
    var containsControlCharacter: Bool {
        unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) }
    }
}

extension SSHTunnelOptions {
    /// The SSH server's host name as typed, without surrounding spaces.
    public var serverHost: String { trimmedHost }
    public var serverUsername: String { trimmedUsername }
    public var hasJumpHosts: Bool { !trimmedJumpHosts.isEmpty }
}

extension SSHTunnelFailure {
    /// The server could not be reached at all (as opposed to a refused login or a changed host key).
    public var meansUnreachable: Bool {
        !passwordRejected && !hostKeyChanged && title != "无法读取私钥"
    }
}
