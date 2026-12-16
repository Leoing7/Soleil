import Foundation
import JavaScriptCore

public struct DangerousCommand: Codable, Equatable, Sendable {
    public let risk: String
    public let match: String
}

public enum CommandGuardError: LocalizedError, Sendable {
    case unavailable, inputTooLarge

    public var errorDescription: String? {
        switch self {
        case .unavailable: "无法校验生产指令"
        case .inputTooLarge: "指令超过 64 KiB"
        }
    }
}

public actor CommandGuard {
    private var context: JSContext?

    public init() {}

    public func detectDangerousCommand(_ text: String) throws -> DangerousCommand? {
        guard text.utf8.count <= 64 * 1024 else { throw CommandGuardError.inputTooLarge }
        let context = try preparedContext()
        context.exception = nil
        guard let detector = context.objectForKeyedSubscript("detectDangerousCommand"),
              let result = detector.call(withArguments: [text]), context.exception == nil
        else { throw CommandGuardError.unavailable }
        if result.isNull { return nil }
        guard let risk = result.forProperty("risk")?.toString(),
              let match = result.forProperty("match")?.toString() else { throw CommandGuardError.unavailable }
        return DangerousCommand(risk: risk, match: String(match.prefix(200)))
    }

    private func preparedContext() throws -> JSContext {
        if let context { return context }
        guard let source = Bundle.module.url(forResource: "command-guard", withExtension: "js"),
              let code = try? String(contentsOf: source, encoding: .utf8),
              let context = JSContext() else { throw CommandGuardError.unavailable }
        context.evaluateScript(code, withSourceURL: source)
        guard context.exception == nil else { throw CommandGuardError.unavailable }
        self.context = context
        return context
    }
}
