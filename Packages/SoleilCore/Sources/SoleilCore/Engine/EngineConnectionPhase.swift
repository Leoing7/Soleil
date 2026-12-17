import Foundation

public enum EngineConnectionPhase: String, Codable, CaseIterable, Hashable, Sendable {
    case resolvingAddress = "resolving-address"
    case tcpConnected = "tcp-connected"
    case tlsCompleted = "tls-completed"
    case nlaCompleted = "nla-completed"
    case capabilitiesCompleted = "capabilities-completed"
    case firstFrame = "first-frame"
}

public enum KeyboardModeFallback: String, Codable, Hashable, Sendable {
    case serverNoUnicode = "server-no-unicode"
}
