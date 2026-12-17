import Darwin
import XCTest
@testable import SoleilCore

/// Drives `SDLFreeRDPEngine` against a fake engine shell script.
final class SDLFreeRDPEngineTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("SoleilEngineTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    /// Writes an executable script that records argv, stdin and the event env var.
    private func makeFakeEngine(_ body: String) throws -> URL {
        let url = directory.appendingPathComponent("fake-freerdp")
        let script = """
        #!/bin/sh
        printf '%s\\n' "$@" > "$OUT_DIR/argv"
        printf '%s' "$SOLEIL_EVENT_PROTOCOL" > "$OUT_DIR/env"
        cat > "$OUT_DIR/stdin"
        \(body)
        """
        try script.write(to: url, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
        return url
    }

    private func run(_ engineURL: URL, arguments: [String], logFile: URL? = nil,
                     timeout: TimeInterval = 20, logHeader: String = "fake /p:********",
                     note: String? = nil) async throws -> [SessionEvent] {
        let engine = SDLFreeRDPEngine(executableURL: engineURL, environmentOverrides: ["OUT_DIR": directory.path])
        let session = try engine.start(SessionLaunchRequest(arguments: arguments, logHeader: logHeader,
                                                            logFileURL: logFile))
        if let note { session.appendNote(note) }
        let collector = Task { () -> [SessionEvent] in
            var events: [SessionEvent] = []
            for await event in session.events { events.append(event) }
            return events
        }
        let watchdog = Task {
            try await Task.sleep(for: .seconds(timeout))
            session.terminate()
        }
        let events = await collector.value
        watchdog.cancel()
        return events
    }

    private struct MissingOutcome: Error {}

    private func outcome(_ events: [SessionEvent]) throws -> SessionOutcome {
        guard case let .finished(outcome)? = events.last else {
            XCTFail("no finished event: \(events)")
            throw MissingOutcome()
        }
        return outcome
    }

    func testArgumentsGoThroughStdinAndEventsAreParsed() async throws {
        let engine = try makeFakeEngine("""
        echo "plain stdout line"
        echo '@@SOLEIL_EVENT@@ {"v":1,"type":"connecting"}' >&2
        echo 'some log line' >&2
        echo '@@SOLEIL_EVENT@@ {"v":1,"type":"connected","width":1920,"height":1080}' >&2
        echo '@@SOLEIL_EVENT@@ {"v":1,"type":"disconnected"}' >&2
        echo '@@SOLEIL_EVENT@@ {"v":1,"type":"exit","code":132,"tag":"AUTH_FAILURE","message":"nope"}' >&2
        exit 132
        """)
        let args = ["/v:host:3389", "/u:leo", "/p:top secret", "-sdl-connection-dialog"]
        let logFile = directory.appendingPathComponent("logs/session.log")
        let events = try await run(engine, arguments: args, logFile: logFile)

        // argv contains only /args-from:stdin; the password went through stdin.
        XCTAssertEqual(try String(contentsOf: directory.appendingPathComponent("argv"), encoding: .utf8),
                       "/args-from:stdin\n")
        XCTAssertEqual(try String(contentsOf: directory.appendingPathComponent("stdin"), encoding: .utf8),
                       "/v:host:3389\n/u:leo\n/p:top secret\n-sdl-connection-dialog\n")
        XCTAssertEqual(try String(contentsOf: directory.appendingPathComponent("env"), encoding: .utf8), "1")

        guard case .launched = events.first else { return XCTFail("first event \(String(describing: events.first))") }
        let engineEvents = events.compactMap { event -> EngineEvent? in
            if case let .engine(e) = event { return e }
            return nil
        }
        XCTAssertEqual(engineEvents, [.connecting, .connected(width: 1920, height: 1080), .disconnected])

        let result = try outcome(events)
        XCTAssertEqual(result.code, 132)
        XCTAssertEqual(result.tag, "AUTH_FAILURE")
        XCTAssertEqual(result.message, "nope")
        XCTAssertTrue(result.sawEvents)
        XCTAssertTrue(result.didConnect)
        XCTAssertFalse(result.terminatedBySignal)
        XCTAssertEqual(Set(result.logTail), ["plain stdout line", "some log line"])
        XCTAssertEqual(ExitCodeCatalog.error(for: result, endpoint: "host:3389")?.action, .reenterPassword)

        // The log file has the redacted header and the output, never the password.
        let log = try String(contentsOf: logFile, encoding: .utf8)
        XCTAssertTrue(log.contains("fake /p:********"))
        XCTAssertTrue(log.contains("some log line"))
        XCTAssertFalse(log.contains("top secret"))
        let permissions = try FileManager.default.attributesOfItem(atPath: logFile.path)[.posixPermissions] as? Int
        XCTAssertEqual(permissions, 0o600)
    }

    func testWithoutEventsFallsBackToExitStatus() async throws {
        let engine = try makeFakeEngine("""
        echo 'ERRCONNECT_CONNECT_FAILED' >&2
        exit 131
        """)
        let result = try outcome(try await run(engine, arguments: ["/v:h:1"]))
        XCTAssertEqual(result.code, 131)
        XCTAssertEqual(result.tag, "CONN_FAILED")
        XCTAssertFalse(result.sawEvents)
        XCTAssertFalse(result.didConnect)
        XCTAssertEqual(result.logTail, ["ERRCONNECT_CONNECT_FAILED"])
    }

    func testInputSourceEventsReachSessionWithoutEnteringItsLog() async throws {
        let child = try makeFakeEngine("""
        echo '@@SOLEIL_EVENT@@ {"v":1,"type":"connected"}' >&2
        echo '@@SOLEIL_EVENT@@ {"v":1,"type":"input-source","ascii":false,"shortLabel":"中","name":"简体拼音","extra":"synthetic-content"}' >&2
        exit 0
        """)
        let log = directory.appendingPathComponent("input-source.log")
        let events = try await run(child, arguments: ["/v:h:1"], logFile: log)
        XCTAssertTrue(events.contains(.engine(.inputSource(EngineInputSource(ascii: false, shortLabel: "中", name: "简体拼音")))))
        XCTAssertTrue(try outcome(events).logTail.isEmpty)
        let contents = try String(contentsOf: log, encoding: .utf8)
        XCTAssertTrue(contents.contains("connected"))
        XCTAssertFalse(contents.contains("input-source"))
        XCTAssertFalse(contents.contains("synthetic-content"))
    }

    func testPasswordsAreRedactedFromBothStreamsHeaderAndExitWithoutChangingEvents() async throws {
        let password = #"RDP'canary\"/密"#
        let typeAsPassword = "connected"
        let event: [String: Any] = ["v": 1, "type": "exit", "code": 132, "tag": typeAsPassword,
                                    "message": "拒绝 \(password)"]
        let json = try JSONSerialization.data(withJSONObject: event)
        let escaped = String(decoding: json, as: UTF8.self).replacingOccurrences(of: "密", with: "\\u5bc6")
        let child = try makeFakeEngine("""
        printf '%s' \(ShellWords.quote("stdout \(password)"))
        printf '\\n'
        printf '%s\\n' \(ShellWords.quote("stderr \(password)")) >&2
        printf '%s\\n' '@@SOLEIL_EVENT@@ {"v":1,"type":"connected","width":1280,"height":720}' >&2
        printf '%s\\n' \(ShellWords.quote("@@SOLEIL_EVENT@@ \(escaped)")) >&2
        exit 132
        """)
        let header = ShellWords.quote("/p:\(password)") + " /PASSWORD:\(typeAsPassword)"
        let log = directory.appendingPathComponent("redaction.log")
        let events = try await run(child, arguments: ["/p:\(password)", "/PASSWORD:\(typeAsPassword)", "/p:"],
                                   logFile: log, logHeader: header, note: "note \(password)")
        let result = try outcome(events)
        XCTAssertTrue(events.contains(.engine(.connected(width: 1280, height: 720))))
        XCTAssertTrue(result.didConnect)
        XCTAssertEqual(result.code, 132)
        XCTAssertEqual(result.tag, "********")
        XCTAssertEqual(result.message, "拒绝 ********")
        XCTAssertEqual(Set(result.logTail), ["stdout ********", "stderr ********", "[Soleil] note ********"])
        let contents = try String(contentsOf: log, encoding: .utf8)
        XCTAssertFalse(contents.contains(password))
        XCTAssertFalse(contents.contains(typeAsPassword))
        XCTAssertFalse(contents.contains(ShellWords.quote("/p:\(password)")))
        XCTAssertFalse(contents.contains(#"\u5bc6"#))
        XCTAssertTrue(contents.contains("/PASSWORD:********"))
    }

    func testNoPasswordIsDerivedFromEmptyArgumentOrUnrelatedOption() async throws {
        let child = try makeFakeEngine("echo 'ordinary payload'")
        let events = try await run(child, arguments: ["/p:", "/password:", "/u:ordinary", "/proxy:payload"])
        XCTAssertEqual(try outcome(events).logTail, ["ordinary payload"])
    }

    func testHeavyOutputDoesNotBlockThePipe() async throws {
        // ~240 KB on stderr and ~120 KB on stdout, far beyond a 64 KB pipe buffer.
        let engine = try makeFakeEngine("""
        i=0
        while [ $i -lt 3000 ]; do
          echo "noise line $i ................................................................" >&2
          echo "out $i ....................................."
          i=$((i+1))
        done
        echo '@@SOLEIL_EVENT@@ {"v":1,"type":"exit","code":0,"tag":"SUCCESS","message":""}' >&2
        exit 0
        """)
        let result = try outcome(try await run(engine, arguments: ["/v:h:1"], timeout: 30))
        XCTAssertEqual(result.code, 0)
        XCTAssertFalse(result.terminatedByUser, "the watchdog must not have fired")
        XCTAssertEqual(result.logTail.count, SDLFreeRDPEngine.logTailCapacity)
        XCTAssertNil(ExitCodeCatalog.error(for: result, endpoint: "h:1"))
    }

    func testTerminateEndsTheSession() async throws {
        let engine = try makeFakeEngine("""
        echo '@@SOLEIL_EVENT@@ {"v":1,"type":"connected"}' >&2
        exec sleep 30
        """)
        let started = Date()
        let result = try outcome(try await run(engine, arguments: ["/v:h:1"], timeout: 1))
        XCTAssertLessThan(Date().timeIntervalSince(started), 10)
        XCTAssertTrue(result.terminatedBySignal)
        XCTAssertTrue(result.terminatedByUser)
        XCTAssertTrue(result.didConnect)
        XCTAssertNil(ExitCodeCatalog.error(for: result, endpoint: "h:1"))
    }

    func testForceTerminateKillsSameRunningChildThatIgnoresSIGTERM() async throws {
        let child = try makeFakeEngine("""
        trap '' TERM
        echo '@@SOLEIL_EVENT@@ {"v":1,"type":"connected"}' >&2
        exec sleep 30
        """)
        let engine = SDLFreeRDPEngine(executableURL: child, environmentOverrides: ["OUT_DIR": directory.path])
        let session = try engine.start(SessionLaunchRequest(arguments: ["/v:h:1"], logHeader: "", logFileURL: nil))
        let watchdog = Task {
            try await Task.sleep(for: .seconds(5))
            session.forceTerminate()
        }
        defer { watchdog.cancel() }
        var events: [SessionEvent] = []
        for await event in session.events {
            events.append(event)
            if case .engine(.connected) = event {
                session.terminate()
                // SIGTERM is ignored. The same pid must still belong to our child.
                XCTAssertEqual(kill(session.processIdentifier, 0), 0)
                session.forceTerminate()
            }
        }
        let result = try outcome(events)
        XCTAssertEqual(result.code, Int(SIGKILL))
        XCTAssertTrue(result.didConnect)
        XCTAssertTrue(result.terminatedBySignal)
        XCTAssertTrue(result.terminatedByUser)
        XCTAssertNil(ExitCodeCatalog.error(for: result, endpoint: "h:1"))
        session.forceTerminate()
    }

    func testEngineThatIgnoresStdinStillWorks() async throws {
        let url = directory.appendingPathComponent("quick-exit")
        try "#!/bin/sh\nexit 7\n".write(to: url, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
        let result = try outcome(try await run(url, arguments: ["/v:h:1", "/p:x"]))
        XCTAssertEqual(result.code, 7)
    }

    func testMissingExecutableThrows() {
        let engine = SDLFreeRDPEngine(executableURL: directory.appendingPathComponent("missing"))
        XCTAssertThrowsError(try engine.start(SessionLaunchRequest(arguments: ["/v:h"], logHeader: "", logFileURL: nil)))
    }

    func testInvalidArgumentsAreRejectedBeforeLaunch() {
        let engine = SDLFreeRDPEngine(executableURL: URL(fileURLWithPath: "/bin/cat"))
        XCTAssertThrowsError(try engine.start(SessionLaunchRequest(arguments: ["/p:a\nb"], logHeader: "", logFileURL: nil)))
    }

    func testEnvironmentDropsDyldVariables() {
        let env = SDLFreeRDPEngine(executableURL: URL(fileURLWithPath: "/bin/true"),
                                   environmentOverrides: ["EXTRA": "1"]).environment()
        XCTAssertEqual(env["SOLEIL_EVENT_PROTOCOL"], "1")
        XCTAssertEqual(env["EXTRA"], "1")
        XCTAssertFalse(env.keys.contains { $0.hasPrefix("DYLD_") })
    }
}

final class EngineLocatorTests: XCTestCase {
    func testResolution() {
        let app = URL(fileURLWithPath: "/Applications/Soleil.app")
        let bundled = "/Applications/Soleil.app/Contents/Helpers/SoleilSession.app/Contents/MacOS/sdl3-freerdp"
        let present: Set<String> = [bundled, "/opt/homebrew/bin/sdl-freerdp", "/tmp/custom"]
        let locator = EngineLocator(appBundleURL: app) { present.contains($0) }

        XCTAssertEqual(locator.bundledExecutableURL.path, bundled)
        XCTAssertEqual(try locator.resolve(source: .bundled).get().path, bundled)
        XCTAssertEqual(try locator.resolve(source: .homebrew).get().path, "/opt/homebrew/bin/sdl-freerdp")
        XCTAssertEqual(try locator.resolve(source: .custom, customPath: " /tmp/custom ").get().path, "/tmp/custom")
        XCTAssertEqual(locator.resolve(source: .custom, customPath: ""), .failure(.customEmpty))
        XCTAssertEqual(locator.resolve(source: .custom, customPath: "/nope"), .failure(.customMissing(path: "/nope")))

        let empty = EngineLocator(appBundleURL: app) { _ in false }
        XCTAssertEqual(empty.resolve(source: .bundled), .failure(.bundledMissing(path: bundled)))
        XCTAssertEqual(empty.resolve(source: .homebrew), .failure(.homebrewMissing))
    }

    func testLogFileNames() {
        let dir = URL(fileURLWithPath: "/tmp/logs")
        let date = Date(timeIntervalSince1970: 0)
        let url = SessionLogs.newLogFileURL(profileName: "Mac mini/客厅", date: date, in: dir)
        XCTAssertEqual(url.deletingLastPathComponent().path, "/tmp/logs")
        XCTAssertTrue(url.lastPathComponent.hasSuffix("-Mac_mini_客厅.log"), url.lastPathComponent)
    }
}
