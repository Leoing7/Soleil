import Foundation

/// What wins the bandwidth while a remote session to the same device is open.
public enum TransferPriority: String, Codable, CaseIterable, Sendable {
    /// File transfers slow down so the session stays smooth (default).
    case session
    case transfer
    /// File transfers run at the device's `transferRateLimit` while a session is open.
    case fixed

    public var title: String {
        switch self {
        case .session: return "会话优先"
        case .transfer: return "传输优先"
        case .fixed: return "固定限速"
        }
    }

    /// The caps offered for `fixed`, in bytes per second.
    public static let rateChoices: [Int] = [50_000, 100_000, 200_000, 500_000, 1_000_000, 2_000_000, 5_000_000]
    public static let defaultRate = 200_000

    /// "200 KB/s", "1 MB/s", "1.5 MB/s".
    public static func rateTitle(_ bytesPerSecond: Double) -> String {
        if bytesPerSecond < 1_000_000 { return "\(Int((bytesPerSecond / 1000).rounded())) KB/s" }
        let mb = bytesPerSecond / 1_000_000
        return mb == mb.rounded() ? "\(Int(mb)) MB/s" : String(format: "%.1f MB/s", mb)
    }
}

/// A Windows program opened as its own window (RemoteApp) instead of a full desktop.
public struct RemoteApp: Codable, Hashable, Sendable, Identifiable {
    public var id: UUID
    /// Shown in menus and in the window title.
    public var name: String
    /// A path such as `C:\Windows\notepad.exe`, or `||alias` for a published program.
    public var program: String
    public var arguments: String
    public var workingDirectory: String
    /// The program's icon from a scan (96 px PNG, 48 px in older libraries).
    public var icon: Data?
    /// App IDs (lowercased) of windows this program opened under another process,
    /// learned at launch: WPS's ksolaunch.exe hands off to Kingsoft.Office.KPrometheus. They
    /// group, name and find the program's windows like its own. The user's name stays.
    public var windowAppIDs: [String]

    public init(id: UUID = UUID(), name: String, program: String, arguments: String = "",
                workingDirectory: String = "", icon: Data? = nil, windowAppIDs: [String] = []) {
        self.id = id
        self.name = name
        self.program = program
        self.arguments = arguments
        self.workingDirectory = workingDirectory
        self.icon = icon
        self.windowAppIDs = windowAppIDs
    }

    enum CodingKeys: String, CodingKey { case id, name, program, arguments, workingDirectory, icon, windowAppIDs }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(UUID.self, forKey: .id) ?? UUID()
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        program = try c.decodeIfPresent(String.self, forKey: .program) ?? ""
        arguments = try c.decodeIfPresent(String.self, forKey: .arguments) ?? ""
        workingDirectory = try c.decodeIfPresent(String.self, forKey: .workingDirectory) ?? ""
        icon = try c.decodeIfPresent(Data.self, forKey: .icon)
        windowAppIDs = try c.decodeIfPresent([String].self, forKey: .windowAppIDs) ?? []
    }

    /// Without learned App IDs the JSON is what earlier versions wrote.
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encode(program, forKey: .program)
        try c.encode(arguments, forKey: .arguments)
        try c.encode(workingDirectory, forKey: .workingDirectory)
        try c.encodeIfPresent(icon, forKey: .icon)
        if !windowAppIDs.isEmpty { try c.encode(windowAppIDs, forKey: .windowAppIDs) }
    }
}
