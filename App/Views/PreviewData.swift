#if DEBUG
import Foundation
import SoleilCore

/// Sample devices for Xcode Previews only.
@MainActor
enum PreviewData {
    static let profiles: [ConnectionProfile] = [
        ConnectionProfile(name: "书房台式机", host: "192.168.50.20", username: "leo", iconID: "desktop",
                          lastConnectedAt: Date().addingTimeInterval(-3600)),
        ConnectionProfile(name: "办公室工作站", host: "workstation.corp.example", port: 3390,
                          username: "CORP\\leo", resolution: .fixed(2560, 1440), iconID: "pc",
                          lastConnectedAt: Date().addingTimeInterval(-86_400 * 2)),
        ConnectionProfile(name: "测试服务器", host: "fd00::12", username: "administrator",
                          display: DisplayOptions(codec: .gfxAuto), iconID: "server"),
        ConnectionProfile(name: "云桌面", host: "cloud-pc.example.net", username: "leo@example.net",
                          iconID: "cloud"),
    ]

    /// A device with two routes: the LAN at home, and through the SSH server (via a jump host)
    /// when away. Shows the path preview, the route tags and the editor's 线路 tab.
    static let routedProfile = ConnectionProfile(
        name: "家里的 Mac mini", host: "192.168.50.198", username: "leo",
        tunnel: SSHTunnelOptions(host: "home.example.net", port: 2222, username: "leo",
                                 jumpHosts: "bastion.example.net"),
        routes: [
            Route(name: "家里", mode: .direct, host: "192.168.50.198"),
            Route(name: "外出", mode: .sshTunnel, host: "192.168.50.198", qualityPreset: .performanceFirst),
        ],
        iconID: "desktop", lastConnectedAt: Date().addingTimeInterval(-600))

    static let noActions = DeviceActions(connect: { _ in }, edit: { _ in }, duplicate: { _ in },
                                         disconnect: { _ in }, delete: { _ in }, browseFiles: { _ in },
                                         uploadFiles: { _, _ in })

    static func fileBrowsers(_ library: DeviceListViewModel) -> FileBrowsers {
        FileBrowsers(environment: FileBrowserEnvironment(profile: { library.profile(id: $0) },
                                                         sharedControlPath: { _ in nil },
                                                         savedPasswords: SavedPasswords()))
    }
}
#endif
