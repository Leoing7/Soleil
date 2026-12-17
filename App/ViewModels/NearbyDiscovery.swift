import dnssd
import Foundation
import SoleilCore
import Network
import Observation

/// "发现附近的设备". Browses Bonjour while the window is open; each announced host gets
/// one TCP check of port 3389 (nothing is sent). The whole subnet is tried only from
/// "扫描本网段".
@Observable
@MainActor
final class NearbyDiscovery {
    private(set) var list = NearbyDeviceList()
    private(set) var isBrowsing = false
    private(set) var localNetworkDenied = false
    /// Probes done and total while "扫描本网段" runs.
    private(set) var scanProgress: (done: Int, total: Int)?
    private(set) var scanSummary: String?

    @ObservationIgnored private var browsers: [NWBrowser] = []
    @ObservationIgnored private var seen: Set<String> = []
    @ObservationIgnored private var checkedRDP: Set<String> = []
    @ObservationIgnored private var scanTask: Task<Void, Never>?
    @ObservationIgnored private var lookups: [Task<Void, Never>] = []
    @ObservationIgnored private var scanFound = 0

    var devices: [NearbyDevice] { list.devices }
    var isScanning: Bool { scanProgress != nil }

    func start() {
        guard browsers.isEmpty else { return }
        isBrowsing = true
        for type in NearbyService.bonjourTypes {
            let browser = NWBrowser(for: .bonjourWithTXTRecord(type: type, domain: "local."), using: .tcp)
            browser.stateUpdateHandler = { [weak self] state in
                guard case .waiting(let error) = state, case .dns(let code) = error,
                      code == DNSServiceErrorType(kDNSServiceErr_PolicyDenied) else { return }
                Task { @MainActor in self?.localNetworkDenied = true }
            }
            browser.browseResultsChangedHandler = { [weak self] results, _ in
                let found = results.compactMap(Self.sighting(from:))
                Task { @MainActor in self?.received(found) }
            }
            browser.start(queue: .main)
            browsers.append(browser)
        }
    }

    func stop() {
        browsers.forEach { $0.cancel() }
        browsers = []
        lookups.forEach { $0.cancel() }
        lookups = []
        scanTask?.cancel()
        scanTask = nil
        scanProgress = nil
        isBrowsing = false
    }

    /// Starts over the next time the window opens.
    func reset() {
        stop()
        list = NearbyDeviceList()
        seen = []
        checkedRDP = []
        scanSummary = nil
        localNetworkDenied = false
    }

    // MARK: Bonjour

    private struct Sighting: Sendable {
        var name: String
        var type: String
        var domain: String
        var interfaceIndex: UInt32
        var model: String?
        var key: String { "\(type)|\(name)|\(interfaceIndex)" }
    }

    private nonisolated static func sighting(from result: NWBrowser.Result) -> Sighting? {
        guard case let .service(name, type, domain, interface) = result.endpoint else { return nil }
        var model: String?
        if case let .bonjour(txt) = result.metadata { model = txt.dictionary["model"] }
        return Sighting(name: name, type: type, domain: domain, interfaceIndex: UInt32(interface?.index ?? 0),
                        model: model)
    }

    private func received(_ sightings: [Sighting]) {
        for sighting in sightings where seen.insert(sighting.key).inserted {
            if NearbyService(bonjourType: sighting.type) == nil {
                // `_device-info` only carries the model.
                list.addBonjour(instance: sighting.name, type: sighting.type, host: nil, model: sighting.model)
                continue
            }
            lookups.append(Task { await self.resolve(sighting) })
        }
    }

    private func resolve(_ sighting: Sighting) async {
        guard let service = await BonjourResolver.resolve(name: sighting.name, type: sighting.type,
                                                          domain: sighting.domain,
                                                          interfaceIndex: sighting.interfaceIndex),
              !Task.isCancelled else { return }
        let addresses = await BonjourResolver.ipv4Addresses(of: service.host)
        guard !Task.isCancelled else { return }
        list.addBonjour(instance: sighting.name, type: sighting.type, host: service.host, addresses: addresses,
                        port: service.port, model: sighting.model)
        // One check of the remote desktop port per announced host (ProRDP announces nothing).
        for address in addresses where checkedRDP.insert(address).inserted {
            if await TCPProbe.probe(host: address, port: ConnectionProfile.defaultPort,
                                    timeout: SubnetScan.timeout).isReachable, !Task.isCancelled {
                list.addOpenPort(ConnectionProfile.defaultPort, at: address)
            }
        }
        await fillMACs(for: addresses)
    }

    private func fillMACs(for addresses: [String]) async {
        let local = addresses.filter { ARPTable.canLookup(host: $0) }
        for (ip, mac) in await ARPTable.cachedMACs(for: local) where !Task.isCancelled {
            list.setMAC(mac, for: ip)
        }
    }

    // MARK: Scan

    /// "扫描本网段": only on this click.
    func scan() {
        guard scanTask == nil else { return }
        scanSummary = nil
        scanFound = 0
        scanProgress = (0, 0)
        scanTask = Task {
            let targets = SubnetScan.targets(interfaces: await Self.localNetworkInterfaces())
            guard !targets.isEmpty, !Task.isCancelled else {
                scanTask = nil
                scanProgress = nil
                scanSummary = "这台 Mac 没有经 Wi-Fi 或以太网连在 IPv4 局域网上。"
                return
            }
            scanProgress = (0, targets.count * SubnetScan.ports.count)
            await SubnetScan.run(targets, progress: { done, total in
                await MainActor.run { self.scanProgress = (done, total) }
            }, found: { host, port in
                await MainActor.run {
                    self.scanFound += 1
                    self.list.addOpenPort(port, at: host)
                }
            })
            await fillMACs(for: targets)
            let cancelled = Task.isCancelled
            scanTask = nil
            scanProgress = nil
            scanSummary = cancelled ? "已停止扫描。"
                : "扫描了 \(targets.count) 个地址，找到 \(scanFound) 个开着的远程桌面或 SSH 端口。"
        }
    }

    func cancelScan() {
        scanTask?.cancel()
    }

    /// Wi-Fi and wired Ethernet: a VPN's network is not "本网段".
    private static func localNetworkInterfaces() async -> Set<UInt32> {
        let monitor = NWPathMonitor()
        let (paths, continuation) = AsyncStream<NWPath>.makeStream(bufferingPolicy: .bufferingNewest(1))
        monitor.pathUpdateHandler = { continuation.yield($0) }
        monitor.start(queue: DispatchQueue(label: "io.github.leoing7.soleil.scan-interfaces"))
        defer { monitor.cancel() }
        var iterator = paths.makeAsyncIterator()
        guard let path = await iterator.next() else { return [] }
        return Set(path.availableInterfaces.filter { $0.type == .wifi || $0.type == .wiredEthernet }
            .map { UInt32($0.index) })
    }
}
