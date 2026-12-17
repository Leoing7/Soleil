import Foundation

struct DockProxyLease {
    private(set) var started: UInt64
    private(set) var lastReply: UInt64?

    init(started: UInt64) { self.started = started }

    mutating func receivedReply(at now: UInt64) {
        lastReply = now
    }

    mutating func awaitingColdLaunch(at now: UInt64) {
        started = now
    }

    func expired(at now: UInt64, awaitingColdLaunch: Bool) -> Bool {
        let base = lastReply ?? started
        let allowance: UInt64 = lastReply != nil ? 8_000_000_000 : awaitingColdLaunch ? 25_000_000_000 : 6_000_000_000
        return now >= base && now - base >= allowance
    }
}
