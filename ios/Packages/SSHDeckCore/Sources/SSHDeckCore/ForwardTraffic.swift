import Foundation
import os

public struct TrafficBytes: Codable, Sendable, Equatable {
    public var down = 0
    public var up = 0
    mutating func add(down: Int, up: Int) {
        self.down += down
        self.up += up
    }
}

public struct TrafficConnection: Encodable, Sendable {
    public let id: String
    public let from: String
    public let to: String
    public let since: Int64
    public fileprivate(set) var down = 0, up = 0, rateDown = 0, rateUp = 0
    fileprivate var pending = TrafficBytes()
    private enum CodingKeys: CodingKey { case id, from, to, since, down, up, rateDown, rateUp }
}

public struct TrafficSnapshot: Encodable, Sendable {
    public var status = "stopped"
    public var active = 0
    public var conns: [TrafficConnection] = []
    public var rate = TrafficBytes()
    public var session = TrafficBytes()
    public var peak = TrafficBytes()
    public var series: [TrafficBytes] = []
    public init() {}
}

// Advance complete one-second buckets on activity or reads. No timer or polling
// client is required, and pausing the UI never spreads a burst across idle time.
final class ForwardTraffic: Sendable {
    private struct State {
        var running = true
        var second: Int
        var connections: [String: TrafficConnection] = [:]
        var pending = TrafficBytes()
        var session = TrafficBytes()
        var series: [TrafficBytes] = []

        mutating func advance(_ now: Int) {
            let gap = now - second
            guard gap > 0 else { return }
            second = now
            if gap > 60 { series.removeAll(keepingCapacity: true) }
            else { series.append(pending) }
            series.append(contentsOf: repeatElement(TrafficBytes(), count: min(gap - 1, 60)))
            if series.count > 60 { series.removeFirst(series.count - 60) }
            pending = TrafficBytes()
            for key in connections.keys {
                guard var connection = connections[key] else { continue }
                connection.rateDown = gap == 1 ? connection.pending.down : 0
                connection.rateUp = gap == 1 ? connection.pending.up : 0
                connection.pending = TrafficBytes()
                connections[key] = connection
            }
        }
    }

    private let state: OSAllocatedUnfairLock<State>
    private let start = ContinuousClock.now

    init() { state = .init(initialState: State(second: 0)) }
    private var elapsed: Int { Int(start.duration(to: .now).components.seconds) }

    func open(from: String, to: String, at second: Int? = nil) -> String {
        let id = UUID().uuidString
        state.withLock { s in
            guard s.running else { return }
            s.advance(second ?? elapsed)
            s.connections[id] = .init(id: id, from: from, to: to, since: Int64(Date().timeIntervalSince1970 * 1000))
        }
        return id
    }

    func record(_ id: String, down: Int = 0, up: Int = 0, at second: Int? = nil) {
        state.withLock { s in
            guard s.running, s.connections[id] != nil else { return }
            s.advance(second ?? elapsed)
            s.connections[id]?.down += down
            s.connections[id]?.up += up
            s.connections[id]?.pending.add(down: down, up: up)
            s.pending.add(down: down, up: up)
            s.session.add(down: down, up: up)
        }
    }

    func end(_ id: String) { state.withLock { _ = $0.connections.removeValue(forKey: id) } }
    func stop() { state.withLock { $0 = State(running: false, second: 0) } }

    func snapshot(at second: Int? = nil) -> TrafficSnapshot {
        let s = state.withLock { value in
            if value.running { value.advance(second ?? elapsed) }
            return value
        }
        var result = TrafficSnapshot()
        guard s.running else { return result }
        result.status = "running"
        result.active = s.connections.count
        result.rate = s.series.last ?? TrafficBytes()
        result.session = s.session
        result.series = s.series
        result.peak.down = s.series.map(\.down).max() ?? 0
        result.peak.up = s.series.map(\.up).max() ?? 0
        result.conns = Array(s.connections.values.sorted {
            let a = $0.rateDown + $0.rateUp, b = $1.rateDown + $1.rateUp
            return a == b ? $0.id < $1.id : a > b
        }.prefix(100))
        return result
    }
}
