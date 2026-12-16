import Foundation
import Network
import SSHDeckCore

#if DEBUG && targetEnvironment(simulator)
extension DeckModel {
    private struct Manifest: Decodable {
        let uri: String
        let devices: [DesktopDevice]
    }

    private func fixtureManifest() async throws -> Manifest {
        guard let fixturePort, let url = URL(string: "http://127.0.0.1:\(fixturePort)/manifest") else {
            throw AppError.invalid
        }
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: URLRequest(url: url, timeoutInterval: 5))
        guard data.count < 4096, (response as? HTTPURLResponse)?.statusCode == 200 else { throw AppError.invalid }
        return try JSONDecoder().decode(Manifest.self, from: data)
    }

    func fixtureTransfer() async throws -> PairTransfer {
        try await receivePair(fixtureManifest().uri)
    }

    func prepareSmoke() async throws -> Bool {
        guard let requestedScreen else { return false }
        if await config.snapshot().hosts.isEmpty {
            _ = try await commitPair(fixtureTransfer())
        }
        if requestedScreen == "devices", await config.snapshot().devices.isEmpty {
            for device in try await fixtureManifest().devices {
                try await config.saveDevice(device, password: device.id == "studio" ? UUID().uuidString : nil)
            }
        }
        if requestedScreen == "settings" {
            try await verifyFixturePIN()
            LaunchMeasurement.log("SSHDECK_FIXTURE_PIN_VERIFIED")
        }
        return true
    }

    func fixtureTraffic() async throws -> RPCValue {
        guard requestedScreen == "traffic", fixturePort != nil, let forward = openForwards["direct-fixture"],
              let port = NWEndpoint.Port(rawValue: UInt16(forward.port)) else { throw AppError.invalid }
        let socket = NWConnection(host: "127.0.0.1", port: port, using: .tcp)
        socket.start(queue: .global(qos: .utility))
        Self.drain(socket)
        Task {
            defer { socket.cancel() }
            let sizes = [4096, 1024, 8192, 256, 4096, 6144, 2048]
            for tick in 0..<60 where forward.isActive {
                socket.send(content: Data(repeating: 0, count: sizes[(tick / 5) % sizes.count]),
                            completion: .contentProcessed { _ in })
                do { try await Task.sleep(for: .milliseconds(200)) } catch { break }
            }
        }
        try await Task.sleep(for: .milliseconds(7200))
        let sample = forward.live
        guard sample.active > 0, sample.rate.up > 0, sample.rate.down > 0, sample.series.count >= 6 else {
            throw AppError.invalid
        }
        LaunchMeasurement.log("SOLEIL_LOOPBACK down=\(sample.session.down) up=\(sample.session.up) active=\(sample.active)")
        return .bool(true)
    }

    nonisolated private static func drain(_ connection: NWConnection) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { _, _, done, error in
            if !done && error == nil { drain(connection) }
        }
    }

    private func verifyFixturePIN() async throws {
        let scope = "dev.sshdeck.ios.fixture.pin." + UUID().uuidString
        guard let settings = UserDefaults(suiteName: scope) else { throw AppError.lockFailed }
        let access = AppAccess(vault: KeychainVault(service: scope), settings: settings)
        let number = Int.random(in: 100_000...999_998)
        let candidate = String(number)
        let wrong = String(number + 1)
        try await access.enable(pin: candidate)
        guard access.enabled, access.hasPIN, try await !access.verify(wrong), try await access.verify(candidate) else {
            throw AppError.lockFailed
        }
        try await access.disable(pin: candidate)
        guard !access.enabled, !access.hasPIN else { throw AppError.lockFailed }
    }
}
#endif
