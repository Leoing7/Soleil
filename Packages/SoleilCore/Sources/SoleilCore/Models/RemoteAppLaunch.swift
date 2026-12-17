import Foundation

/// Why a RemoteApp cannot be passed to the engine.
public enum RemoteAppError: Error, Equatable, Sendable {
    case emptyProgram
    /// FreeRDP splits `/app:` at commas and treats quotes and a trailing backslash specially,
    /// with no clean escape, so these characters are refused instead of mangled.
    case unsafeCharacter(field: RemoteAppField)
    case tooLong(field: RemoteAppField)

    public var message: String {
        switch self {
        case .emptyProgram: return "没有填写程序路径。"
        case .unsafeCharacter(let field):
            return "\(field.title)里不能有逗号、引号、换行或结尾的反斜杠。"
        case .tooLong(let field): return "\(field.title)太长了。"
        }
    }
}

public enum RemoteAppField: String, Sendable {
    case name, program, arguments, workingDirectory

    public var title: String {
        switch self {
        case .name: return "名称"
        case .program: return "程序路径"
        case .arguments: return "参数"
        case .workingDirectory: return "起始文件夹"
        }
    }

    /// RAIL limits in UTF-16 units (the engine checks again: 259 / 7999 / 259).
    var maxLength: Int {
        switch self {
        case .name: return 259
        case .program, .workingDirectory: return 259
        case .arguments: return 7999
        }
    }
}

extension RemoteApp {
    /// Values as they go to the engine.
    public var trimmed: RemoteApp {
        var app = self
        app.name = name.trimmingCharacters(in: .whitespaces)
        app.program = program.trimmingCharacters(in: .whitespaces)
        app.arguments = arguments.trimmingCharacters(in: .whitespaces)
        app.workingDirectory = workingDirectory.trimmingCharacters(in: .whitespaces)
        return app
    }

    /// What the menu shows: the name, else the file name of the program.
    public var displayName: String {
        let name = name.trimmingCharacters(in: .whitespaces)
        if !name.isEmpty { return name }
        let program = program.trimmingCharacters(in: .whitespaces)
        if program.hasPrefix("||") { return String(program.dropFirst(2)) }
        let file = program.split(whereSeparator: { $0 == "\\" || $0 == "/" }).last.map(String.init) ?? program
        return file.hasSuffix(".exe") || file.hasSuffix(".EXE") ? String(file.dropLast(4)) : file
    }

    public func validate() throws(RemoteAppError) {
        let app = trimmed
        guard !app.program.isEmpty else { throw .emptyProgram }
        for (field, value) in [(RemoteAppField.name, app.name), (.program, app.program),
                               (.arguments, app.arguments), (.workingDirectory, app.workingDirectory)] {
            if value.utf16.count > field.maxLength { throw .tooLong(field: field) }
            if !Self.isSafe(value) { throw .unsafeCharacter(field: field) }
        }
    }

    static func isSafe(_ value: String) -> Bool {
        if value.hasSuffix("\\") { return false }
        return !value.unicodeScalars.contains { scalar in
            scalar == "," || scalar == "\"" || scalar == "'" || scalar.value < 0x20 || scalar.value == 0x7F
                || CharacterSet.newlines.contains(scalar)
        }
    }

    /// `/app:program:<p>,name:<n>,cmd:<a>,workdir:<w>`, leaving out empty parts.
    public func engineArgument() throws(RemoteAppError) -> String {
        try validate()
        let app = trimmed
        var parts = ["program:\(app.program)", "name:\(displayName)"]
        if !app.arguments.isEmpty { parts.append("cmd:\(app.arguments)") }
        if !app.workingDirectory.isEmpty { parts.append("workdir:\(app.workingDirectory)") }
        return "/app:" + parts.joined(separator: ",")
    }

    /// The control request that opens this program in a running RemoteApp session.
    public func executeCommand() throws(RemoteAppError) -> EngineControlCommand {
        try validate()
        let app = trimmed
        return .railExec(program: app.program, arguments: app.arguments, workingDirectory: app.workingDirectory)
    }
}

/// A full desktop launch turned into a RemoteApp launch.
public enum RemoteAppLaunch {
    /// Options that only make sense for one desktop window.
    static func isDesktopOnly(_ argument: String) -> Bool {
        argument == "/f" || argument.hasPrefix("/smart-sizing")
    }

    /// Drops the desktop-only window options and adds `/app:`. Works on the real and the
    /// preview arguments alike.
    public static func arguments(_ desktop: [String], app: RemoteApp) throws(RemoteAppError) -> [String] {
        let appArgument = try app.engineArgument()
        return desktop.filter { !isDesktopOnly($0) } + [appArgument]
    }
}

/// Why Windows did not open a program (`TS_RAIL_EXEC_RESULT`, MS-RDPERP 2.2.2.8.1).
public enum RemoteAppExecResult {
    public static let notInAllowList = 3

    public static func reason(_ code: Int) -> String {
        switch code {
        case 1: return "Windows 的远程程序组件没有加载。"
        case 2: return "Windows 读不懂这个打开请求。"
        case notInAllowList: return "这台电脑只允许打开发布过的远程程序，这个程序不在允许列表里。"
        case 5: return "Windows 上找不到这个程序，请检查程序路径。"
        case 7: return "远程会话已锁定，解锁后再打开。"
        default: return "Windows 没有打开这个程序（错误 \(code)）。"
        }
    }

    public static func detail(_ code: Int) -> String {
        guard code == notInAllowList else { return reason(code) }
        return reason(code) + "\n\n在设备的“主机信息”中开启“允许打开任意程序”，然后重新连接。"
    }

    public static func error(_ code: Int, program: String) -> SessionError {
        SessionError(code: -1, tag: "RAIL_EXEC", title: "无法打开“\(program)”", detail: detail(code),
                     action: .editConnection)
    }
}
