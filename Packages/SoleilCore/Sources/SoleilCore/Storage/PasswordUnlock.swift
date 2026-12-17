import Foundation

/// Proves the Mac's owner is present (Touch ID or the login password) before Soleil
/// reads a saved password. The app uses `LAContext`; tests use a fake.
public protocol UserPresenceGate: Sendable {
    /// False when the user cancels or the check fails.
    func verify(reason: String) async -> Bool
}

/// How long one verification unlocks the saved passwords.
public enum PasswordUnlockGrace: Int, CaseIterable, Identifiable, Sendable {
    case everyTime = 0
    case fiveMinutes = 5
    case fifteenMinutes = 15

    public var id: Int { rawValue }

    public var title: String {
        switch self {
        case .everyTime: return "每次都问"
        case .fiveMinutes: return "5 分钟内不再问"
        case .fifteenMinutes: return "15 分钟内不再问"
        }
    }

    public var duration: Duration { .seconds(rawValue * 60) }
}

/// An extra check Soleil itself makes before it reads a saved password.
///
/// A connection the user starts asks once for both of its passwords (RDP and SSH); the
/// answer lasts for that attempt (`attemptLifetime`). A success also unlocks every saved
/// password for the grace period. Work nobody started by hand (automatic reconnects,
/// waiting transfers) never asks: it reads saved passwords only while unlocked.
@MainActor
public final class PasswordUnlock {
    public struct Settings: Equatable, Sendable {
        public var isEnabled: Bool
        public var grace: PasswordUnlockGrace

        public init(isEnabled: Bool, grace: PasswordUnlockGrace) {
            self.isEnabled = isEnabled
            self.grace = grace
        }
    }

    /// How long the answer for one connection attempt counts (the password sheets in between).
    public static let attemptLifetime: Duration = .seconds(120)

    private struct Answer {
        let allowed: Bool
        let at: ContinuousClock.Instant
    }

    private let gate: any UserPresenceGate
    private let settings: @MainActor () -> Settings
    private let now: @MainActor () -> ContinuousClock.Instant
    private var unlockedAt: ContinuousClock.Instant?
    private var answers: [UUID: Answer] = [:]
    private var prompt: Task<Bool, Never>?
    public var onLock: (() -> Void)?

    public init(gate: any UserPresenceGate, settings: @escaping @MainActor () -> Settings,
                now: @escaping @MainActor () -> ContinuousClock.Instant = { .now }) {
        self.gate = gate
        self.settings = settings
        self.now = now
    }

    /// Never asks: for previews and tests that do not care.
    public static func disabled() -> PasswordUnlock {
        PasswordUnlock(gate: OpenGate(), settings: { Settings(isEnabled: false, grace: .fiveMinutes) })
    }

    public var isEnabled: Bool { settings().isEnabled }

    /// Off, or within the grace period of the last verification (never with "每次都问").
    public var isUnlocked: Bool {
        let settings = settings()
        guard settings.isEnabled else { return true }
        guard settings.grace != .everyTime, let unlockedAt else { return false }
        return now() - unlockedAt < settings.grace.duration
    }

    /// Work nobody started by hand never asks, so it may read only while unlocked.
    public var allowsUnattendedRead: Bool { isUnlocked }

    /// Whether the current attempt for `id` may read saved passwords now.
    public func mayRead(for id: UUID) -> Bool {
        isUnlocked || answer(for: id)?.allowed == true
    }

    /// Whether reading for `id` must ask first: on, locked, and not asked during this attempt.
    public func needsVerification(for id: UUID) -> Bool {
        !isUnlocked && answer(for: id) == nil
    }

    /// The user started a new connection: ask again unless unlocked.
    public func beginAttempt(_ id: UUID) {
        answers[id] = nil
    }

    /// Asks the user (concurrent callers share one prompt) and records the answer for `id`.
    @discardableResult
    public func verify(for id: UUID, device: String) async -> Bool {
        if isUnlocked { return true }
        if let answer = answer(for: id) { return answer.allowed }
        let task: Task<Bool, Never>
        if let prompt {
            task = prompt
        } else {
            let gate = gate
            let reason = Self.reason(device: device)
            task = Task { await gate.verify(reason: reason) }
            prompt = task
        }
        let allowed = await task.value
        if prompt == task { prompt = nil }
        let time = now()
        answers[id] = Answer(allowed: allowed, at: time)
        if allowed { unlockedAt = time }
        return allowed
    }

    /// The screen locked, the Mac went to sleep, or the setting changed.
    public func lock() {
        unlockedAt = nil
        answers = [:]
        onLock?()
    }

    /// Completes the system's "“Soleil”正在尝试…" sentence.
    public static func reason(device: String) -> String {
        "使用“\(device)”保存在钥匙串中的密码"
    }

    private func answer(for id: UUID) -> Answer? {
        guard let answer = answers[id] else { return nil }
        guard now() - answer.at < Self.attemptLifetime else {
            answers[id] = nil
            return nil
        }
        return answer
    }
}

private struct OpenGate: UserPresenceGate {
    func verify(reason: String) async -> Bool { true }
}
