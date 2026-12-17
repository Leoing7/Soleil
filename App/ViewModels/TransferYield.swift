import Foundation
import SoleilCore

/// One session sample as the transfer throttle sees it.
struct TransferYieldSample: Equatable {
    var time: Date
    var rttMs: Double?
    var fps: Double?
    var downloadMbps: Double?
}

/// The open session that shares a device's bandwidth with its file transfers.
struct TransferYieldSession {
    var name: String
    /// Oldest first.
    var samples: [TransferYieldSample]
}

extension SessionMetricsSnapshot {
    /// Round trip, shown frame rate and download rate of the recent samples, oldest first.
    func yieldSamples(limit: Int = 30) -> [TransferYieldSample] {
        var previousEngineTime: UInt64?
        var result: [TransferYieldSample] = []
        for record in recentRecords.suffix(limit * 3) {
            guard case .sample(let sample) = record else { continue }
            let measured = PerformanceMeasurement(sample, previousEngineTime: previousEngineTime, nominalInterval: 1)
            if let time = sample.engine?.t { previousEngineTime = time }
            result.append(TransferYieldSample(time: sample.time, rttMs: measured.values[.rttMs],
                                              fps: measured.values[.presentedFPS],
                                              downloadMbps: measured.values[.downloadMbps]))
        }
        return Array(result.suffix(limit))
    }
}

@MainActor
enum TransferYieldSource {
    /// The established session to this device, or to another device on the same SSH server
    /// or machine, if there is one.
    static func session(for profileID: UUID, library: DeviceListViewModel,
                        coordinator: SessionCoordinator) -> TransferYieldSession? {
        guard let profile = library.profile(id: profileID) else { return nil }
        let server = profile.tunnel.serverHost.isEmpty ? nil : profile.tunnel.summary
        let machine = profile.tunnel.serverHost.lowercased()
        let match = library.profiles.first { candidate in
            guard coordinator.status(of: candidate.id)?.isEstablished == true else { return false }
            if candidate.id == profileID { return true }
            if let server, !candidate.tunnel.serverHost.isEmpty, candidate.tunnel.summary == server { return true }
            return !machine.isEmpty && !candidate.tunnel.enabled
                && candidate.host.trimmingCharacters(in: .whitespaces).lowercased() == machine
        }
        guard let match, let snapshot = coordinator.metrics.snapshot(for: match.id) else { return nil }
        return TransferYieldSession(name: match.name, samples: snapshot.yieldSamples())
    }

    static func speedTest(for profileID: UUID, coordinator: SessionCoordinator) async -> ConnectionSpeedMeasurement? {
        await coordinator.metrics.store.speedTests(for: profileID).first?.measurement
    }
}
