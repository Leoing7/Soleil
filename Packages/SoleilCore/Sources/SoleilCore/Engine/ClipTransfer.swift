import Foundation

/// One paste of files from the remote clipboard into a Mac app, as the engine reports it
/// (`clip-transfer`): `running` with 0 bytes when it starts, `running` at most four times a
/// second while it reads, then once `done`, `failed` or `cancelled`.
public struct ClipTransfer: Equatable, Sendable {
    public enum State: String, Equatable, Sendable {
        case running, done, failed, cancelled
    }

    public let job: UInt32
    public let state: State
    public let bytes: UInt64
    /// The sizes the server announced, 0 if it announced none.
    public let total: UInt64
    /// The pasted top level item.
    public let name: String

    public init(job: UInt32, state: State, bytes: UInt64, total: UInt64, name: String) {
        self.job = job
        self.state = state
        self.bytes = bytes
        self.total = total
        self.name = name
    }
}

/// The pastes the progress panel shows. Quick pastes never show: a paste appears once it has
/// run for `showDelay`, an ended one stays a moment so the result can be read, and a failure
/// always shows.
public struct ClipPasteTracker: Sendable {
    public struct Item: Equatable, Identifiable, Sendable {
        public var id: String { "\(session.uuidString)-\(job)" }
        /// The engine instance, not the device: each engine numbers its pastes from 1.
        public let session: UUID
        public let sessionName: String
        public let job: UInt32
        public var name: String
        public var bytes: UInt64
        public var total: UInt64
        public var state: ClipTransfer.State
        public let startedAt: Date
        public var endedAt: Date?

        /// nil while the size is unknown.
        public var fraction: Double? {
            total > 0 ? min(1, Double(bytes) / Double(total)) : nil
        }
    }

    public static let showDelay: TimeInterval = 0.5
    public static let doneLinger: TimeInterval = 2
    public static let cancelledLinger: TimeInterval = 1.5
    public static let failedLinger: TimeInterval = 6
    static let maximumItems = 16

    public private(set) var items: [Item] = []

    public init() {}

    public var isEmpty: Bool { items.isEmpty }

    public mutating func consume(_ transfer: ClipTransfer, session: UUID, sessionName: String, now: Date) {
        if let index = items.firstIndex(where: { $0.session == session && $0.job == transfer.job }) {
            guard items[index].state == .running else { return }
            items[index].bytes = max(items[index].bytes, transfer.bytes)
            items[index].total = transfer.total
            items[index].state = transfer.state
            if transfer.state != .running { items[index].endedAt = now }
        } else {
            // A job is always announced running first; a stray end changes nothing.
            guard transfer.state == .running else { return }
            items.append(Item(session: session, sessionName: sessionName, job: transfer.job, name: transfer.name,
                              bytes: transfer.bytes, total: transfer.total, state: .running, startedAt: now))
            if items.count > Self.maximumItems { items.removeFirst(items.count - Self.maximumItems) }
        }
        prune(now: now)
    }

    /// The session's engine is gone: its running pastes cannot finish.
    public mutating func sessionEnded(_ session: UUID, now: Date) {
        for index in items.indices where items[index].session == session && items[index].state == .running {
            items[index].state = .failed
            items[index].endedAt = now
        }
    }

    public func visible(now: Date) -> [Item] {
        items.filter { item in
            let shownAt = item.startedAt.addingTimeInterval(Self.showDelay)
            guard let end = item.endedAt else { return now >= shownAt }
            switch item.state {
            case .running: return now >= shownAt
            case .done: return end >= shownAt && now < end.addingTimeInterval(Self.doneLinger)
            case .cancelled: return end >= shownAt && now < end.addingTimeInterval(Self.cancelledLinger)
            case .failed: return now < end.addingTimeInterval(Self.failedLinger)
            }
        }
    }

    public mutating func prune(now: Date) {
        items.removeAll { item in
            guard let end = item.endedAt else { return false }
            return now >= end.addingTimeInterval(Self.failedLinger)
        }
    }
}
