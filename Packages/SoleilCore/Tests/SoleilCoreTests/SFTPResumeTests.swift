import CryptoKit
import Darwin
import XCTest
@testable import SoleilCore

/// E (resumable transfers) and AM (throttle) against OpenSSH's sftp-server.
final class SFTPResumeTests: XCTestCase {
    private static let sftpServer = URL(fileURLWithPath: "/usr/libexec/sftp-server")
    /// `SOLEIL_RESUME_MIB=512 swift test --filter SFTPResumeTests` runs the acceptance size.
    private static let sizeMiB = Int(ProcessInfo.processInfo.environment["SOLEIL_RESUME_MIB"] ?? "") ?? 48

    private func connect() async throws -> SFTPConnection {
        try XCTSkipUnless(FileManager.default.isExecutableFile(atPath: Self.sftpServer.path))
        let connection = SFTPConnection(arguments: [], executableURL: Self.sftpServer)
        try await connection.open(timeout: .seconds(10))
        return connection
    }

    private func makeDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-resume-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        let resolved = try XCTUnwrap(realpath(url.path, nil))
        defer { free(resolved) }
        return URL(fileURLWithPath: String(cString: resolved), isDirectory: true)
    }

    private func randomData(_ count: Int) -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        arc4random_buf(&bytes, count)
        return Data(bytes)
    }

    private func sha256(_ url: URL) throws -> String {
        SHA256.hash(data: try Data(contentsOf: url, options: .alwaysMapped)).map { String(format: "%02x", $0) }.joined()
    }

    /// Starts `operation` with a throttled meter, cuts the connection once `bytes` arrived,
    /// and checks that it failed because the connection ended.
    private func interrupt<T: Sendable>(_ connection: SFTPConnection, after bytes: UInt64,
                                        _ operation: @escaping @Sendable (TransferMeter) async throws -> T)
        async throws {
        let meter = TransferMeter(throttle: TransferThrottle(bytesPerSecond: 24_000_000))
        let task = Task { try await operation(meter) }
        let deadline = ContinuousClock.now + .seconds(30)
        while meter.bytes < bytes && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        connection.close()
        do {
            _ = try await task.value
            XCTFail("should have been interrupted")
        } catch {
            XCTAssertEqual(error as? SFTPError, .connectionClosed, "\(error)")
        }
    }

    private func partNames(_ url: URL) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: url.path).filter { $0.hasSuffix(".soleil-part") }
    }

    func testInterruptedDownloadContinuesAndMatches() async throws {
        let remote = try makeDirectory()
        let local = try makeDirectory()
        let source = remote.appendingPathComponent("big.bin")
        try randomData(Self.sizeMiB * 1024 * 1024 + 4321).write(to: source)
        let resume = TransferResume()

        let first = try await connect()
        let listing = try await first.client.files(in: remote.path)
        let file = try XCTUnwrap(listing.first)
        let plan = try await first.client.downloadPlan(for: file)
        try await interrupt(first, after: plan.totalBytes / 3) { meter in
            try await first.client.download(plan, named: "big.bin", into: local, meter: meter, resume: resume)
        }
        XCTAssertEqual(try partNames(local), [TransferResume.partName("big.bin", token: resume.token)])
        XCTAssertTrue(resume.hasProgress)

        let second = try await connect()
        defer { second.close() }
        let again = try await second.client.downloadPlan(for: file)
        let meter = TransferMeter()
        let result = try await second.client.download(again, named: "big.bin", into: local, meter: meter, resume: resume)
        XCTAssertGreaterThan(meter.resumedBytes, 0)
        XCTAssertEqual(meter.bytes, plan.totalBytes)
        XCTAssertFalse(resume.restartedFromZero)
        XCTAssertEqual(try sha256(result), try sha256(source))
        XCTAssertEqual(try partNames(local), [])
    }

    func testChangedSourceStartsOver() async throws {
        let remote = try makeDirectory()
        let local = try makeDirectory()
        let source = remote.appendingPathComponent("log.bin")
        let size = 24 * 1024 * 1024
        try randomData(size).write(to: source)
        let resume = TransferResume()

        let first = try await connect()
        let listing = try await first.client.files(in: remote.path)
        let file = try XCTUnwrap(listing.first)
        let plan = try await first.client.downloadPlan(for: file)
        try await interrupt(first, after: plan.totalBytes / 3) { meter in
            try await first.client.download(plan, named: "log.bin", into: local, meter: meter, resume: resume)
        }

        // Same size, new content and modification time.
        let changed = randomData(size)
        try changed.write(to: source)
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(60)],
                                              ofItemAtPath: source.path)
        let second = try await connect()
        defer { second.close() }
        let again = try await second.client.downloadPlan(for: file)
        let meter = TransferMeter()
        let result = try await second.client.download(again, named: "log.bin", into: local, meter: meter, resume: resume)
        XCTAssertTrue(resume.restartedFromZero)
        XCTAssertEqual(meter.resumedBytes, 0)
        XCTAssertEqual(try Data(contentsOf: result), changed)
        XCTAssertEqual(try partNames(local), [])
    }

    func testPartThatNoLongerMatchesStartsOver() async throws {
        let remote = try makeDirectory()
        let local = try makeDirectory()
        let data = randomData(24 * 1024 * 1024)
        try data.write(to: remote.appendingPathComponent("disk.img"))
        let resume = TransferResume()

        let first = try await connect()
        let listing = try await first.client.files(in: remote.path)
        let file = try XCTUnwrap(listing.first)
        let plan = try await first.client.downloadPlan(for: file)
        try await interrupt(first, after: plan.totalBytes / 3) { meter in
            try await first.client.download(plan, named: "disk.img", into: local, meter: meter, resume: resume)
        }
        // Damage a byte inside the window checked before continuing.
        let confirmed = resume.confirmedBytes("")
        XCTAssertGreaterThan(confirmed, 1000)
        let part = local.appendingPathComponent(TransferResume.partName("disk.img", token: resume.token))
        let handle = try FileHandle(forUpdating: part)
        try handle.seek(toOffset: confirmed - 1000)
        let byte = try XCTUnwrap(handle.read(upToCount: 1)).first ?? 0
        try handle.seek(toOffset: confirmed - 1000)
        handle.write(Data([byte ^ 0xFF]))
        try handle.close()

        let second = try await connect()
        defer { second.close() }
        let meter = TransferMeter()
        let result = try await second.client.download(try await second.client.downloadPlan(for: file),
                                                      named: "disk.img", into: local, meter: meter, resume: resume)
        XCTAssertTrue(resume.restartedFromZero)
        XCTAssertEqual(meter.resumedBytes, 0)
        XCTAssertEqual(try Data(contentsOf: result), data)
    }

    func testInterruptedFolderUploadContinuesAndMatches() async throws {
        let remote = try makeDirectory()
        let local = try makeDirectory()
        let folder = local.appendingPathComponent("照片")
        try FileManager.default.createDirectory(at: folder.appendingPathComponent("raw"), withIntermediateDirectories: true)
        let small = randomData(8 * 1024 * 1024)
        let large = randomData(24 * 1024 * 1024 + 99)
        try small.write(to: folder.appendingPathComponent("a.jpg"))
        try large.write(to: folder.appendingPathComponent("raw/b.dng"))
        let plan = try TransferPlan.upload(folder)
        let resume = TransferResume()

        let first = try await connect()
        try await interrupt(first, after: 16 * 1024 * 1024) { meter in
            try await first.client.upload(plan, named: "照片", into: remote.path, meter: meter, resume: resume)
        }
        XCTAssertEqual(try partNames(remote), [TransferResume.partName("照片", token: resume.token)])

        let second = try await connect()
        defer { second.close() }
        let meter = TransferMeter()
        let path = try await second.client.upload(try TransferPlan.upload(folder), named: "照片", into: remote.path,
                                                  meter: meter, resume: resume)
        XCTAssertGreaterThanOrEqual(meter.resumedBytes, UInt64(small.count))
        XCTAssertEqual(meter.bytes, plan.totalBytes)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path + "/a.jpg")), small)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path + "/raw/b.dng")), large)
        XCTAssertEqual(try partNames(remote), [])
    }

    func testCancelRemovesTheKeptPart() async throws {
        let remote = try makeDirectory()
        let local = try makeDirectory()
        try randomData(16 * 1024 * 1024).write(to: remote.appendingPathComponent("x.bin"))
        let resume = TransferResume()
        let connection = try await connect()
        defer { connection.close() }
        let listing = try await connection.client.files(in: remote.path)
        let file = try XCTUnwrap(listing.first)
        let plan = try await connection.client.downloadPlan(for: file)
        let meter = TransferMeter(throttle: TransferThrottle(bytesPerSecond: 8_000_000))
        let task = Task { try await connection.client.download(plan, named: "x.bin", into: local, meter: meter,
                                                               resume: resume) }
        while meter.bytes < 2 * 1024 * 1024 { try await Task.sleep(for: .milliseconds(5)) }
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("should be cancelled")
        } catch {
            XCTAssertTrue(error is CancellationError, "\(error)")
        }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: local.path), [])
        XCTAssertFalse(resume.hasProgress)
    }

    func testContiguousProgress() {
        var progress = ContiguousProgress(from: 100)
        progress.add(offset: 300, count: 100)
        XCTAssertEqual(progress.end, 100)
        progress.add(offset: 100, count: 150)
        XCTAssertEqual(progress.end, 250)
        progress.add(offset: 250, count: 50)
        XCTAssertEqual(progress.end, 400)
        progress.add(offset: 0, count: 10)
        XCTAssertEqual(progress.end, 400)
    }

    // MARK: AM throttle

    func testThrottleHoldsTheRate() async throws {
        let throttle = TransferThrottle(bytesPerSecond: 4_000_000)
        let started = ContinuousClock.now
        for _ in 0..<32 { try await throttle.take(128 * 1024) }
        let elapsed = (ContinuousClock.now - started) / .seconds(1)
        let rate = Double(32 * 128 * 1024) / elapsed
        XCTAssertEqual(rate, 4_000_000, accuracy: 400_000, "\(rate)")

        XCTAssertEqual(TransferThrottle(bytesPerSecond: 10).bytesPerSecond, TransferThrottle.minimumRate)
        XCTAssertEqual(TransferThrottle(bytesPerSecond: .infinity).bytesPerSecond, TransferThrottle.minimumRate)
        // Requests shrink with the cap: a quarter second of it, at least 8 KiB.
        XCTAssertEqual(TransferThrottle(bytesPerSecond: 150_000).chunkSize(256 * 1024), 37_500)
        XCTAssertEqual(TransferThrottle(bytesPerSecond: 16_000).chunkSize(256 * 1024), 8 * 1024)
        XCTAssertEqual(TransferThrottle().chunkSize(256 * 1024), 256 * 1024)
        throttle.setRate(nil)
        let free = ContinuousClock.now
        for _ in 0..<100 { try await throttle.take(1 << 20) }
        XCTAssertLessThan(ContinuousClock.now - free, .milliseconds(50))
    }

    func testThrottledTransfersStayWithinTenPercent() async throws {
        let remote = try makeDirectory()
        let local = try makeDirectory()
        let data = randomData(12 * 1024 * 1024)
        try data.write(to: remote.appendingPathComponent("v.mov"))
        let connection = try await connect()
        defer { connection.close() }
        let client = connection.client
        let listing = try await client.files(in: remote.path)
        let file = try XCTUnwrap(listing.first)
        let plan = try await client.downloadPlan(for: file)
        let rate = 6_000_000.0

        var started = ContinuousClock.now
        let downloaded = try await client.download(plan, named: "v.mov", into: local,
                                                   meter: TransferMeter(throttle: TransferThrottle(bytesPerSecond: rate)))
        var measured = Double(data.count) / ((ContinuousClock.now - started) / .seconds(1))
        XCTAssertEqual(measured, rate, accuracy: rate * 0.1, "download \(measured)")

        started = ContinuousClock.now
        _ = try await client.upload(try TransferPlan.upload(downloaded), named: "v.mov", into: remote.path,
                                    meter: TransferMeter(throttle: TransferThrottle(bytesPerSecond: rate)))
        measured = Double(data.count) / ((ContinuousClock.now - started) / .seconds(1))
        XCTAssertEqual(measured, rate, accuracy: rate * 0.1, "upload \(measured)")
    }
}

final class TransferYieldTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_800_000_000)

    func testFirstCapComesFromSpeedTestOrFirstSeconds() {
        let measured = TransferYieldPolicy(speedTestBytesPerSecond: 50_000_000, baselineRTT: 20, baselineFPS: 60)
        XCTAssertEqual(measured.cap, 30_000_000)
        XCTAssertEqual(TransferYieldPolicy(speedTestBytesPerSecond: 100, baselineRTT: nil, baselineFPS: nil).cap,
                       TransferThrottle.minimumRate)

        var probing = TransferYieldPolicy(speedTestBytesPerSecond: nil, baselineRTT: 20, baselineFPS: 60)
        probing.observeTransfer(bytes: 0, at: start)
        probing.observeTransfer(bytes: 20_000_000, at: start + 2)
        XCTAssertNil(probing.cap, "still measuring")
        probing.observeTransfer(bytes: 30_000_000, at: start + 3)
        XCTAssertEqual(probing.cap ?? 0, 6_000_000, accuracy: 1)
    }

    /// 64 requests of 32 KiB are 2 MiB on their way: 8 s of a 2 Mbit/s link that no cap can
    /// take back. Limited or measuring transfers keep far less in flight.
    func testInFlightBytesFollowTheCap() {
        let throttle = TransferThrottle()
        XCTAssertEqual(throttle.inFlightLimit(2 << 20), 2 << 20, "no session, no limit")
        throttle.setProbing(true)
        XCTAssertEqual(throttle.inFlightLimit(2 << 20), TransferThrottle.probeWindow)
        throttle.setRate(150_000)
        XCTAssertEqual(throttle.inFlightLimit(2 << 20), 75_000, "half a second of the cap")
        throttle.setProbing(false)
        throttle.setRate(TransferThrottle.minimumRate)
        XCTAssertEqual(throttle.inFlightLimit(2 << 20), 16 * 1024, "two smallest requests")
        throttle.setRate(nil)
        XCTAssertEqual(throttle.inFlightLimit(2 << 20), 2 << 20)
    }

    /// Measured 2026-12-07 on a 2 Mbit/s link: a speed test from the unlimited network kept the
    /// cap far above the link for 18 s while it halved down. The first 3 s now settle it.
    func testFirstSecondsLowerAStaleSpeedTest() {
        var stale = TransferYieldPolicy(speedTestBytesPerSecond: 50_000_000, baselineRTT: 10, baselineFPS: 30)
        stale.observeTransfer(bytes: 0, at: start)
        stale.observeTransfer(bytes: 400_000, at: start + 2)
        XCTAssertEqual(stale.cap, 30_000_000, "still measuring")
        XCTAssertTrue(stale.isMeasuring)
        stale.observeTransfer(bytes: 690_000, at: start + 3)
        XCTAssertEqual(stale.cap ?? 0, 138_000, accuracy: 1)
        XCTAssertFalse(stale.isMeasuring)
        XCTAssertEqual(stale.initialCap ?? 0, 138_000, accuracy: 1, "recovery stops at the link, not the test")
        stale.observeTransfer(bytes: 50_000_000, at: start + 20)
        XCTAssertEqual(stale.cap ?? 0, 138_000, accuracy: 1, "measured once")

        var lower = TransferYieldPolicy(speedTestBytesPerSecond: 250_000, baselineRTT: 10, baselineFPS: 30)
        lower.observeTransfer(bytes: 0, at: start)
        lower.observeTransfer(bytes: 30_000_000, at: start + 3)
        XCTAssertEqual(lower.cap ?? 0, 150_000, accuracy: 1, "a lower speed test stays")
    }

    func testHalvesOnSlowerSessionAndRecovers() {
        var policy = TransferYieldPolicy(speedTestBytesPerSecond: 40_000_000, baselineRTT: 20, baselineFPS: 60)
        policy.observeSession(rttMs: 45, fps: 60, downloadMbps: 20, at: start)
        XCTAssertEqual(policy.cap, 24_000_000, "one bad sample is not enough")
        policy.observeSession(rttMs: 45, fps: 60, downloadMbps: 20, at: start + 1)
        XCTAssertEqual(policy.cap, 12_000_000)
        policy.observeSession(rttMs: 45, fps: 60, downloadMbps: 20, at: start + 2)
        XCTAssertEqual(policy.cap, 12_000_000, "waits before halving again")
        policy.observeSession(rttMs: 21, fps: 30, downloadMbps: 20, at: start + 6)
        policy.observeSession(rttMs: 21, fps: 30, downloadMbps: 20, at: start + 7)
        XCTAssertEqual(policy.cap, 6_000_000, "frame rate fell by half while busy")

        var time = start + 8
        for _ in 0..<10 {
            policy.observeSession(rttMs: 21, fps: 58, downloadMbps: 20, at: time)
            time += 1
        }
        XCTAssertEqual(policy.cap, 6_000_000, "not yet 10 s calm")
        policy.observeSession(rttMs: 21, fps: 58, downloadMbps: 20, at: time)
        XCTAssertEqual(policy.cap ?? 0, 7_200_000, accuracy: 1)
        for _ in 0..<60 {
            time += 1
            policy.observeSession(rttMs: 21, fps: 58, downloadMbps: 20, at: time)
        }
        XCTAssertEqual(policy.cap, 24_000_000, "back to the first cap, no higher")
    }

    func testTwoMegabitLinkStartsAt150KBAndHalvesTo75KB() {
        // A 2 Mbit/s speed test is 250,000 B/s; the old 1 MB/s floor kept the cap at 8 Mbit/s.
        var policy = TransferYieldPolicy(speedTestBytesPerSecond: 250_000, baselineRTT: 40, baselineFPS: 30)
        XCTAssertEqual(policy.cap ?? 0, 150_000, accuracy: 1)
        policy.observeSession(rttMs: 120, fps: 30, downloadMbps: 1.5, at: start)
        policy.observeSession(rttMs: 120, fps: 30, downloadMbps: 1.5, at: start + 1)
        XCTAssertEqual(policy.cap ?? 0, 75_000, accuracy: 1)
        let throttle = TransferThrottle(bytesPerSecond: policy.cap)
        XCTAssertEqual(throttle.bytesPerSecond ?? 0, 75_000, accuracy: 1)
    }

    func testIgnoresNoiseAndIdleScreens() {
        var lan = TransferYieldPolicy(speedTestBytesPerSecond: 100_000_000, baselineRTT: 1, baselineFPS: 60)
        for second in 0..<5 {
            lan.observeSession(rttMs: 4, fps: 5, downloadMbps: 0.1, at: start + TimeInterval(second))
        }
        XCTAssertEqual(lan.cap, 60_000_000, "3 ms more on a LAN and an idle screen are fine")

        var floor = TransferYieldPolicy(speedTestBytesPerSecond: 2_000_000, baselineRTT: 20, baselineFPS: nil)
        for second in stride(from: 0, to: 60, by: 1) {
            floor.observeSession(rttMs: 200, fps: nil, downloadMbps: nil, at: start + TimeInterval(second))
        }
        XCTAssertEqual(floor.cap, TransferThrottle.minimumRate)
        XCTAssertEqual(TransferYieldPolicy.median([3, 1, 2, .nan]), 2)
        XCTAssertNil(TransferYieldPolicy.median([]))
    }
}
