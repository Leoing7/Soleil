import Darwin
import Synchronization
import XCTest
@testable import SoleilCore

final class EngineControlServerTests: XCTestCase {
    func testControlOnlyAcceptsTheExpectedProcessAndCleansUp() throws {
        let server = try EngineControlServer()
        defer { server.stop() }
        server.expect(processID: getpid())
        let child = try peer(server, script: """
        import socket, sys
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(2)
        s.connect(sys.argv[1])
        assert s.recv(1) == b''
        """)
        child.waitUntilExit()
        XCTAssertEqual(child.terminationStatus, 0)
        let attributes = try FileManager.default.attributesOfItem(atPath: server.socketPath)
        XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        server.stop()
        XCTAssertFalse(FileManager.default.fileExists(atPath: server.directory.path))
    }

    @MainActor
    func testRoundTripUsesMatchingRequestIDWithFragmentedReply() async throws {
        let server = try EngineControlServer()
        defer { server.stop() }
        let ready = Pipe()
        let child = try peer(server, stdout: ready, script: #"""
        import json, socket, sys
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(3)
        s.connect(sys.argv[1])
        print('ready', flush=True)
        req = json.loads(s.makefile('rb').readline())
        assert req['cmd'] == 'type-text' and req['text'] == '验收\nfixture'
        s.sendall(b'{"id":')
        s.sendall(str(req['id']).encode() + b',"ok":true}\n')
        """#)
        defer { if child.isRunning { child.terminate() } }
        server.expect(processID: child.processIdentifier)
        XCTAssertEqual(String(decoding: ready.fileHandleForReading.availableData, as: UTF8.self), "ready\n")
        try await Task.sleep(for: .milliseconds(100))
        try await server.send(.typeText("验收\nfixture"))
        child.waitUntilExit()
        XCTAssertEqual(child.terminationStatus, 0)
    }

    @MainActor
    func testRailExecNotReadyCanBeRetriedOnTheSameSocket() async throws {
        let server = try EngineControlServer()
        defer { server.stop() }
        let ready = Pipe()
        let child = try peer(server, stdout: ready, script: #"""
        import json, socket, sys
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(3)
        s.connect(sys.argv[1])
        print('ready', flush=True)
        requests = s.makefile('rb')
        for program, error in [('first.exe', 'remoteapp-not-ready'), ('first.exe', None),
                               ('second.exe', 'operation-failed')]:
            req = json.loads(requests.readline())
            assert req['cmd'] == 'rail-exec' and req['program'] == program
            reply = {'id': req['id'], 'ok': error is None}
            if error is not None:
                reply['error'] = error
            s.sendall(json.dumps(reply).encode() + b'\n')
        """#)
        defer { if child.isRunning { child.terminate() } }
        server.expect(processID: child.processIdentifier)
        XCTAssertEqual(String(decoding: ready.fileHandleForReading.availableData, as: UTF8.self), "ready\n")
        try await Task.sleep(for: .milliseconds(100))

        let first = EngineControlCommand.railExec(program: "first.exe", arguments: "", workingDirectory: "")
        do {
            try await server.send(first)
            XCTFail("The engine has not accepted the request yet")
        } catch let error as EngineControlError {
            XCTAssertEqual(error, .remoteAppNotReady)
        }
        try await server.send(first)
        do {
            try await server.send(.railExec(program: "second.exe", arguments: "", workingDirectory: ""))
            XCTFail("The engine rejected the second request")
        } catch let error as EngineControlError {
            XCTAssertEqual(error, .rejected)
        }
        child.waitUntilExit()
        XCTAssertEqual(child.terminationStatus, 0)
    }

    @MainActor
    func testALaterReplyCanFinishFirst() async throws {
        let (server, child) = try await connectedPeer(#"""
        a = read(); assert a['cmd'] == 'type-text'
        b = read(); assert b['cmd'] == 'ctrl-alt-del'
        answer(b)
        time.sleep(0.3)
        answer(a)
        """#)
        defer { server.stop(); if child.isRunning { child.terminate() } }
        let order = Mutex<[String]>([])
        async let typing: Void = {
            try await server.send(.typeText("long"))
            order.withLock { $0.append("typing") }
        }()
        try await Task.sleep(for: .milliseconds(50))
        try await server.send(.ctrlAltDel)
        order.withLock { $0.append("cad") }
        try await typing
        XCTAssertEqual(order.withLock { $0 }, ["cad", "typing"])
        child.waitUntilExit()
        XCTAssertEqual(child.terminationStatus, 0)
    }

    @MainActor
    func testALateReplyAfterATimeoutIsDropped() async throws {
        let (server, child) = try await connectedPeer(#"""
        a = read()
        time.sleep(0.5)
        answer(a)
        b = read()
        time.sleep(0.2)
        answer(b)
        """#)
        defer { server.stop(); if child.isRunning { child.terminate() } }
        let started = ContinuousClock.now
        do {
            try await server.send(.ctrlAltDel, timeout: .milliseconds(200))
            XCTFail("The first request should time out")
        } catch let error as EngineControlError {
            XCTAssertEqual(error, .timedOut)
        }
        try await server.send(.fullscreen(.toggle))
        // Only the second reply, sent 0.7 s in, may finish the second request.
        XCTAssertGreaterThan(started.duration(to: .now), .milliseconds(650))
        child.waitUntilExit()
        XCTAssertEqual(child.terminationStatus, 0)
    }

    @MainActor
    func testTwoRepliesInOneWrite() async throws {
        let (server, child) = try await connectedPeer(#"""
        a = read(); b = read()
        s.sendall(reply(b) + reply(a))
        """#)
        defer { server.stop(); if child.isRunning { child.terminate() } }
        async let first: Void = server.send(.ctrlAltDel)
        try await Task.sleep(for: .milliseconds(50))
        try await server.send(.fullscreen(.on))
        try await first
        child.waitUntilExit()
        XCTAssertEqual(child.terminationStatus, 0)
    }

    @MainActor
    func testTypingWaitsForTheTypingBeforeIt() async throws {
        let (server, child) = try await connectedPeer(#"""
        one = read(); assert one['cmd'] == 'type-text' and one['text'] == 'one'
        cad = read(); assert cad['cmd'] == 'ctrl-alt-del', cad
        answer(cad)
        time.sleep(0.2)
        answer(one)
        two = read(); assert two['cmd'] == 'type-text' and two['text'] == 'two'
        answer(two)
        """#)
        defer { server.stop(); if child.isRunning { child.terminate() } }
        async let one: Void = server.send(.typeText("one"))
        try await Task.sleep(for: .milliseconds(50))
        async let two: Void = server.send(.typeText("two"))
        try await Task.sleep(for: .milliseconds(50))
        try await server.send(.ctrlAltDel)
        try await one
        try await two
        child.waitUntilExit()
        XCTAssertEqual(child.terminationStatus, 0)
    }

    @MainActor
    func testATimedOutTypingThatNeverLeftIsNotSent() async throws {
        let (server, child) = try await connectedPeer(#"""
        one = read(); assert one['text'] == 'one'
        time.sleep(0.4)
        answer(one)
        nxt = read(); assert nxt['cmd'] == 'ctrl-alt-del', nxt
        answer(nxt)
        """#)
        defer { server.stop(); if child.isRunning { child.terminate() } }
        async let one: Void = server.send(.typeText("one"))
        try await Task.sleep(for: .milliseconds(50))
        do {
            try await server.send(.typeText("two"), timeout: .milliseconds(100))
            XCTFail("The second typing waits behind the first and times out")
        } catch let error as EngineControlError {
            XCTAssertEqual(error, .timedOut)
        }
        try await one
        try await server.send(.ctrlAltDel)
        child.waitUntilExit()
        XCTAssertEqual(child.terminationStatus, 0)
    }

    @MainActor
    func testAClosedConnectionEndsWaitingRequests() async throws {
        let (server, child) = try await connectedPeer(#"""
        read()
        s.close()
        """#)
        defer { server.stop(); if child.isRunning { child.terminate() } }
        do {
            try await server.send(.ctrlAltDel)
            XCTFail("The engine closed the socket")
        } catch let error as EngineControlError {
            XCTAssertEqual(error, .disconnected)
        }
        child.waitUntilExit()
        XCTAssertFalse(server.isConnected)
    }

    @MainActor
    func testCancellingEndsOnlyThatRequest() async throws {
        let (server, child) = try await connectedPeer(#"""
        a = read(); b = read()
        time.sleep(0.3)
        answer(b); answer(a)
        """#)
        defer { server.stop(); if child.isRunning { child.terminate() } }
        let typing = Task { try await server.send(.typeText("long")) }
        try await Task.sleep(for: .milliseconds(50))
        async let other: Void = server.send(.ctrlAltDel)
        try await Task.sleep(for: .milliseconds(50))
        typing.cancel()
        do {
            try await typing.value
            XCTFail("Cancelled")
        } catch is CancellationError {}
        try await other
        child.waitUntilExit()
        XCTAssertEqual(child.terminationStatus, 0)
    }

    /// A Python engine stand-in with `read()`, `reply(request)` and `answer(request)`.
    @MainActor
    private func connectedPeer(_ body: String) async throws -> (EngineControlServer, Process) {
        let server = try EngineControlServer()
        let ready = Pipe()
        let indented = body.split(separator: "\n", omittingEmptySubsequences: false).joined(separator: "\n")
        let child = try peer(server, stdout: ready, script: """
        import json, socket, sys, time
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(5)
        s.connect(sys.argv[1])
        lines = s.makefile('rb')
        def read():
            return json.loads(lines.readline())
        def reply(req, ok=True):
            return json.dumps({'id': req['id'], 'ok': ok}).encode() + b'\\n'
        def answer(req, ok=True):
            s.sendall(reply(req, ok))
        print('ready', flush=True)
        \(indented)
        """)
        server.expect(processID: child.processIdentifier)
        XCTAssertEqual(String(decoding: ready.fileHandleForReading.availableData, as: UTF8.self), "ready\n")
        try await Task.sleep(for: .milliseconds(100))
        return (server, child)
    }

    private func peer(_ server: EngineControlServer, stdout: Pipe? = nil, script: String) throws -> Process {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
        process.arguments = ["-c", script, server.socketPath]
        if let stdout { process.standardOutput = stdout }
        else { process.standardOutput = FileHandle.nullDevice }
        process.standardError = FileHandle.nullDevice
        try process.run()
        return process
    }
}
