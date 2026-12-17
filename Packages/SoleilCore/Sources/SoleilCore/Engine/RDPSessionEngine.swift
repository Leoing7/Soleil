import Foundation

/// How a session process ended.
public struct SessionOutcome: Equatable, Sendable {
    /// Exit code (from the engine's exit event if present, else the process status),
    /// or the signal number when `terminatedBySignal`.
    public var code: Int
    public var tag: String?
    public var message: String?
    public var terminatedBySignal: Bool
    /// Soleil itself asked the process to stop (app quit).
    public var terminatedByUser: Bool
    /// The engine spoke the Soleil event protocol at least once.
    public var sawEvents: Bool
    /// Whether the session reached the connected state.
    public var didConnect: Bool
    /// Last log lines (never contains the password).
    public var logTail: [String]
    public var logFileURL: URL?

    public init(code: Int, tag: String? = nil, message: String? = nil, terminatedBySignal: Bool = false,
                terminatedByUser: Bool = false, sawEvents: Bool = false, didConnect: Bool = false,
                logTail: [String] = [], logFileURL: URL? = nil) {
        self.code = code
        self.tag = tag
        self.message = message
        self.terminatedBySignal = terminatedBySignal
        self.terminatedByUser = terminatedByUser
        self.sawEvents = sawEvents
        self.didConnect = didConnect
        self.logTail = logTail
        self.logFileURL = logFileURL
    }
}

public enum SessionEvent: Equatable, Sendable {
    case launched(pid: Int32)
    case engine(EngineEvent)
    case finished(SessionOutcome)
}

public struct SessionLaunchRequest: Sendable {
    /// Full argument list, including the password. Written to stdin, never logged.
    public var arguments: [String]
    /// Redacted command shown at the top of the log file.
    public var logHeader: String
    public var logFileURL: URL?

    public init(arguments: [String], logHeader: String, logFileURL: URL?) {
        self.arguments = arguments
        self.logHeader = logHeader
        self.logFileURL = logFileURL
    }
}

/// A running remote desktop session.
public protocol RDPSession: AnyObject, Sendable {
    var processIdentifier: Int32 { get }
    /// Ends after `.finished`.
    var events: AsyncStream<SessionEvent> { get }
    /// A bounded stream of categorized warnings and errors, without engine message text.
    var diagnosticLogs: AsyncStream<MetricsEvent> { get }
    /// Asks the engine to quit (SIGTERM).
    func terminate()
    /// Stops the engine after a graceful quit has timed out.
    func forceTerminate()
    func logTail() -> [String]
    /// Records a redacted application message in the same order as engine output.
    func appendNote(_ message: String)
}

public extension RDPSession {
    var diagnosticLogs: AsyncStream<MetricsEvent> { AsyncStream { $0.finish() } }
    func forceTerminate() { terminate() }
}

/// Starts session processes. Implementations: `SDLFreeRDPEngine`.
public protocol RDPSessionEngine: Sendable {
    var executableURL: URL { get }
    func start(_ request: SessionLaunchRequest) throws -> any RDPSession
}
