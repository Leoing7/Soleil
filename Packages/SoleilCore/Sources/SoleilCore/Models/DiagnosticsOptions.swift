import Foundation

public struct DiagnosticsOptions: Codable, Hashable, Sendable {
    public var collectRemoteLoad: Bool
    public var remoteProcessName: String
    public var troubleshootNextConnection: Bool

    public init(collectRemoteLoad: Bool = true, remoteProcessName: String = "",
                troubleshootNextConnection: Bool = false) {
        self.collectRemoteLoad = collectRemoteLoad
        self.remoteProcessName = remoteProcessName
        self.troubleshootNextConnection = troubleshootNextConnection
    }

    enum CodingKeys: String, CodingKey { case collectRemoteLoad, remoteProcessName, troubleshootNextConnection }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(collectRemoteLoad: try fields.decodeIfPresent(Bool.self, forKey: .collectRemoteLoad) ?? true,
                  remoteProcessName: try fields.decodeIfPresent(String.self, forKey: .remoteProcessName) ?? "",
                  troubleshootNextConnection: try fields.decodeIfPresent(Bool.self, forKey: .troubleshootNextConnection) ?? false)
    }
}

public enum SessionDropDestination: String, Codable, CaseIterable, Hashable, Sendable {
    case desktop, downloads, transferFolder

    public var title: String {
        switch self {
        case .desktop: return "远程桌面"
        case .downloads: return "远程的下载文件夹"
        case .transferFolder: return "Soleil 中转文件夹"
        }
    }
}
