import AppIntents
import Foundation
import SoleilCore

/// A saved device in Shortcuts and Spotlight.
struct DeviceEntity: AppEntity, Identifiable {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Soleil 设备"
    static let defaultQuery = DeviceQuery()

    let id: UUID
    let name: String
    let address: String

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)", subtitle: "\(address)")
    }

    init(_ profile: ConnectionProfile) {
        id = profile.id
        name = profile.name
        address = profile.routeDescription
    }
}

struct DeviceQuery: EntityStringQuery {
    @MainActor
    private func saved() -> [ConnectionProfile] {
        guard let links = DeviceLinks.shared else { return [] }
        return links.library.profiles.filter { !links.library.temporaryIDs.contains($0.id) }
    }

    func entities(for identifiers: [UUID]) async throws -> [DeviceEntity] {
        await MainActor.run { saved().filter { identifiers.contains($0.id) }.map(DeviceEntity.init) }
    }

    func entities(matching string: String) async throws -> [DeviceEntity] {
        await MainActor.run { QuickConnect.matches(string, in: saved()).map(DeviceEntity.init) }
    }

    func suggestedEntities() async throws -> [DeviceEntity] {
        await MainActor.run { QuickConnect.matches("", in: saved()).prefix(20).map(DeviceEntity.init) }
    }
}

enum DeviceIntentError: Error, CustomLocalizedStringResourceConvertible {
    case notRunning
    case failed(String)

    var localizedStringResource: LocalizedStringResource {
        switch self {
        case .notRunning: return "Soleil 还没有准备好，请稍后再试。"
        case .failed(let message): return "\(message)"
        }
    }
}

@MainActor
private func performDeviceAction(_ action: SoleilLink.Action, on device: DeviceEntity) throws {
    guard let links = DeviceLinks.shared else { throw DeviceIntentError.notRunning }
    do throws(DeviceLinks.Failure) {
        try links.perform(action, on: try links.profile(named: device.id.uuidString))
    } catch {
        throw DeviceIntentError.failed(error.localizedDescription)
    }
}

struct ConnectDeviceIntent: AppIntent {
    static let title: LocalizedStringResource = "连接设备"
    static let description = IntentDescription("用 Soleil 连接一台已保存的设备。")
    static let openAppWhenRun = true

    @Parameter(title: "设备") var device: DeviceEntity

    static var parameterSummary: some ParameterSummary { Summary("连接 \(\.$device)") }

    @MainActor
    func perform() async throws -> some IntentResult {
        try performDeviceAction(.connect, on: device)
        return .result()
    }
}

struct WakeDeviceIntent: AppIntent {
    static let title: LocalizedStringResource = "唤醒设备"
    static let description = IntentDescription("向一台已保存、设置了网络唤醒的设备发送唤醒包。")

    @Parameter(title: "设备") var device: DeviceEntity

    static var parameterSummary: some ParameterSummary { Summary("唤醒 \(\.$device)") }

    @MainActor
    func perform() async throws -> some IntentResult {
        try performDeviceAction(.wake, on: device)
        return .result()
    }
}

struct OpenDeviceFilesIntent: AppIntent {
    static let title: LocalizedStringResource = "打开设备的文件窗口"
    static let description = IntentDescription("打开一台已保存设备的 SFTP 文件窗口。")
    static let openAppWhenRun = true

    @Parameter(title: "设备") var device: DeviceEntity

    static var parameterSummary: some ParameterSummary { Summary("打开 \(\.$device) 的文件") }

    @MainActor
    func perform() async throws -> some IntentResult {
        try performDeviceAction(.files, on: device)
        return .result()
    }
}

struct DisconnectDeviceIntent: AppIntent {
    static let title: LocalizedStringResource = "断开设备"
    static let description = IntentDescription("断开一台设备正在运行的会话。")

    @Parameter(title: "设备") var device: DeviceEntity

    static var parameterSummary: some ParameterSummary { Summary("断开 \(\.$device)") }

    @MainActor
    func perform() async throws -> some IntentResult {
        try performDeviceAction(.disconnect, on: device)
        return .result()
    }
}

struct SoleilShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: ConnectDeviceIntent(), phrases: ["用 \(.applicationName) 连接 \(\.$device)",
                                                             "\(.applicationName) 连接"],
                    shortTitle: "连接设备", systemImageName: "desktopcomputer")
        AppShortcut(intent: WakeDeviceIntent(), phrases: ["用 \(.applicationName) 唤醒 \(\.$device)",
                                                          "\(.applicationName) 唤醒"],
                    shortTitle: "唤醒设备", systemImageName: "power")
        AppShortcut(intent: OpenDeviceFilesIntent(), phrases: ["用 \(.applicationName) 打开 \(\.$device) 的文件",
                                                               "\(.applicationName) 文件"],
                    shortTitle: "打开文件窗口", systemImageName: "folder")
        AppShortcut(intent: DisconnectDeviceIntent(), phrases: ["用 \(.applicationName) 断开 \(\.$device)",
                                                                "\(.applicationName) 断开"],
                    shortTitle: "断开设备", systemImageName: "xmark.circle")
    }
}
