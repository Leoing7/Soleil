import CoreWLAN
import Darwin
import Foundation
import Network

/// Shares one network path monitor across all sampled engine and SSH processes.
public actor LocalMetricsSampler {
    private struct ProcessReading {
        var pid: Int32
        var started: UInt64
        var userNanoseconds: UInt64
        var systemNanoseconds: UInt64
        var memoryBytes: UInt64
        var sampledAt: ContinuousClock.Instant

        init?(pid: Int32?) {
            guard let pid, pid > 0 else { return nil }
            var usage = rusage_info_v4()
            let result = withUnsafeMutablePointer(to: &usage) { pointer in
                pointer.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) {
                    proc_pid_rusage(pid, RUSAGE_INFO_V4, $0)
                }
            }
            guard result == 0 else { return nil }
            self.pid = pid
            started = usage.ri_proc_start_abstime
            userNanoseconds = usage.ri_user_time
            systemNanoseconds = usage.ri_system_time
            memoryBytes = usage.ri_phys_footprint
            sampledAt = .now
        }

        func metrics(since prior: ProcessReading?) -> ProcessMetrics {
            guard let prior, prior.pid == pid, prior.started == started,
                  userNanoseconds >= prior.userNanoseconds, systemNanoseconds >= prior.systemNanoseconds else {
                return ProcessMetrics(memoryBytes: memoryBytes)
            }
            let duration = prior.sampledAt.duration(to: sampledAt).components
            let seconds = Double(duration.seconds) + Double(duration.attoseconds) / 1e18
            guard seconds > 0 else { return ProcessMetrics(memoryBytes: memoryBytes) }
            let cpu = Double(userNanoseconds - prior.userNanoseconds) + Double(systemNanoseconds - prior.systemNanoseconds)
            return ProcessMetrics(cpuPercent: cpu / 1e9 / seconds * 100, memoryBytes: memoryBytes)
        }
    }

    private let monitor = NWPathMonitor()
    private var readings: [UUID: (engine: ProcessReading?, ssh: ProcessReading?)] = [:]

    public init() {
        monitor.start(queue: DispatchQueue(label: "io.github.leoing7.soleil.metrics-network", qos: .utility))
    }

    deinit { monitor.cancel() }

    private var awdlReading: (value: Bool?, refreshAfter: ContinuousClock.Instant)?

    public func sample(for sessionID: UUID, enginePID: Int32, sshPID: Int32? = nil) -> MetricsSample {
        let previous = readings[sessionID]
        let engine = ProcessReading(pid: enginePID)
        let ssh = ProcessReading(pid: sshPID)
        readings[sessionID] = (engine, ssh)
        let os = ProcessInfo.processInfo
        return MetricsSample(
            engineProcess: engine?.metrics(since: previous?.engine),
            sshProcess: ssh?.metrics(since: previous?.ssh),
            network: readNetwork(monitor.currentPath),
            thermal: os.thermalState.rawValue,
            lowPowerMode: os.isLowPowerModeEnabled)
    }

    public func remove(_ sessionID: UUID) {
        readings[sessionID] = nil
    }

    private func readNetwork(_ path: NWPath) -> NetworkMetrics {
        var network = NetworkMetrics(available: path.status == .satisfied)
        guard network.available, let interface = path.availableInterfaces.first(where: { path.usesInterfaceType($0.type) })
        else { return network }
        network.interfaceName = interface.name
        switch interface.type {
        case .wifi:
            network.interfaceType = "wifi"
            network.awdlActive = sampleAWDL()
            if let wifi = CWWiFiClient.shared().interface(withName: interface.name) {
                let rssi = wifi.rssiValue()
                let noise = wifi.noiseMeasurement()
                let rate = wifi.transmitRate()
                network.rssiDbm = rssi == 0 ? nil : rssi
                network.noiseDbm = noise == 0 ? nil : noise
                network.transmitRateMbps = rate > 0 && rate.isFinite ? rate : nil
                network.channel = wifi.wlanChannel()?.channelNumber
            }
        case .wiredEthernet: network.interfaceType = "wiredEthernet"
        case .cellular: network.interfaceType = "cellular"
        case .loopback: network.interfaceType = "loopback"
        case .other: network.interfaceType = "other"
        @unknown default: network.interfaceType = "other"
        }
        return network
    }

    private func sampleAWDL() -> Bool? {
        let now = ContinuousClock.now
        if let cached = awdlReading, now < cached.refreshAfter { return cached.value }

        let active = AWDLLowLatency.interfaceIsUp()
        awdlReading = (active, now + .seconds(5))
        return active
    }
}
