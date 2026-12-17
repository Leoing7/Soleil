import Foundation
import SoleilCore
import Observation

/// The steps of one connection attempt, derived from `SessionStatus` changes and the engine's
/// existing `connection-phase` events (TLS done means the login has started). No new engine events.
struct ConnectionProgress: Equatable {
    enum Step: Int, CaseIterable, Identifiable {
        case wake, tunnel, desktop, login

        var id: Int { rawValue }

        var title: String {
            switch self {
            case .wake: return "唤醒"
            case .tunnel: return "建立 SSH 隧道"
            case .desktop: return "连接远程桌面"
            case .login: return "登录"
            }
        }

        var activeTitle: String {
            switch self {
            case .wake: return "正在唤醒"
            case .tunnel: return "正在建立 SSH 隧道"
            case .desktop: return "正在连接远程桌面"
            case .login: return "正在登录"
            }
        }
    }

    let steps: [Step]
    let current: Step
    /// Shown instead of the step's title: route selection, a reconnect, a wait.
    let detail: String?
    /// While waking: when the bounded wait ends.
    let wakeDeadline: Date?
    let startedAt: Date

    var title: String { detail ?? current.activeTitle }
    var number: Int { (steps.firstIndex(of: current) ?? 0) + 1 }

    func isDone(_ step: Step) -> Bool { step.rawValue < current.rawValue }

    /// `nil` once the session is established (or for an engine without events).
    static func make(status: SessionStatus, attempt: ConnectionAttempts.Attempt,
                     routeUsesTunnel: Bool) -> ConnectionProgress? {
        let current: Step
        var detail: String?
        var deadline: Date?
        let login: Step = attempt.loggingIn ? .login : .desktop
        switch status {
        case .connected, .running:
            return nil
        case .checkingBeforeWake:
            current = .wake
            detail = "正在检测设备是否在线"
        case let .waking(until):
            current = .wake
            deadline = until
        case .selectingRoute:
            current = routeUsesTunnel ? .tunnel : .desktop
            detail = status.title
        case .tunneling:
            current = .tunnel
        case .tunnelReconnecting:
            current = .tunnel
            detail = status.title
        case .launching:
            current = .desktop
        case .connecting:
            current = login
        case .reconnecting, .waitingToReconnect, .switchingQuality:
            current = login
            detail = status.title
        }
        var steps: [Step] = []
        if attempt.woke || current == .wake { steps.append(.wake) }
        if routeUsesTunnel || attempt.usedTunnel { steps.append(.tunnel) }
        steps += [.desktop, .login]
        return ConnectionProgress(steps: steps, current: current, detail: detail, wakeDeadline: deadline,
                                  startedAt: attempt.startedAt)
    }
}

/// When each connection attempt started, what it went through, and since when the
/// session has been connected. Fed by two hooks in `SessionCoordinator`.
@MainActor @Observable
final class ConnectionAttempts {
    struct Attempt: Equatable {
        var startedAt: Date
        /// First time the session was established; kept across reconnects.
        var connectedAt: Date?
        var woke = false
        var usedTunnel = false
        /// The engine finished TLS: the login (NLA, logon) is under way.
        var loggingIn = false
        var established = false
    }

    private(set) var attempts: [UUID: Attempt] = [:]

    func statusChanged(_ status: SessionStatus?, for profileID: UUID, at now: Date = .now) {
        guard let status else {
            attempts[profileID] = nil
            return
        }
        var attempt = attempts[profileID] ?? Attempt(startedAt: now)
        if status.isEstablished {
            attempt.established = true
            attempt.loggingIn = false
            if attempt.connectedAt == nil { attempt.connectedAt = now }
        } else if attempt.established {
            // A reconnect or quality switch of a running session starts a new attempt.
            attempt = Attempt(startedAt: now, connectedAt: attempt.connectedAt, usedTunnel: attempt.usedTunnel)
        }
        switch status {
        case .waking: attempt.woke = true
        case .tunneling, .tunnelReconnecting: attempt.usedTunnel = true
        default: break
        }
        attempts[profileID] = attempt
    }

    func engineReached(_ phase: EngineConnectionPhase, for profileID: UUID) {
        switch phase {
        case .resolvingAddress, .tcpConnected: return
        case .tlsCompleted, .nlaCompleted, .capabilitiesCompleted, .firstFrame:
            guard attempts[profileID]?.established == false else { return }
            attempts[profileID]?.loggingIn = true
        }
    }
}

extension SessionCoordinator {
    func progress(for profile: ConnectionProfile) -> ConnectionProgress? {
        guard let status = status(of: profile.id), let attempt = attempts.attempts[profile.id] else { return nil }
        let route = activeRoute(for: profile.id) ?? SessionRouteSelection.preview(for: profile)?.route
        return ConnectionProgress.make(status: status, attempt: attempt,
                                       routeUsesTunnel: route.map { $0.mode == .sshTunnel } ?? profile.tunnel.enabled)
    }

    /// Since when the session has been connected, while it is.
    func connectedSince(_ profileID: UUID) -> Date? {
        guard status(of: profileID)?.isEstablished == true else { return nil }
        return attempts.attempts[profileID]?.connectedAt
    }
}
