import Foundation
import XCTest
@testable import SoleilCore

/// Background jobs, the log window's tail script, 操作记录 and the Agent SSH tools.
final class OpsToolsTests: XCTestCase {
    private var home: URL!
    /// Runs the job scripts on a real host over ssh instead (opt-in, e.g. a Linux machine).
    private var liveHost: String?

    override func setUpWithError() throws {
        home = FileManager.default.temporaryDirectory.appendingPathComponent("soleil-ops-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: home)
    }

    /// Runs a script the way `posixRunner` does: on stdin of `/bin/sh -s`.
    @discardableResult
    private func sh(_ script: String) throws -> (status: Int32, out: Data) {
        let process = Process()
        if let host = liveHost {
            process.executableURL = URL(fileURLWithPath: "/usr/bin/ssh")
            process.arguments = ["-o", "BatchMode=yes", host, "exec /bin/sh -s"]
        } else {
            process.executableURL = URL(fileURLWithPath: "/bin/sh")
            process.arguments = ["-s"]
        }
        var environment = ProcessInfo.processInfo.environment
        environment["HOME"] = home.path
        process.environment = environment
        let input = Pipe(), output = Pipe()
        process.standardInput = input
        process.standardOutput = output
        process.standardError = output
        try process.run()
        input.fileHandleForWriting.write(Data(script.utf8))
        try input.fileHandleForWriting.close()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, data)
    }

    private func list() throws -> [RemoteJob] {
        try XCTUnwrap(JobScript.parseList(String(decoding: try sh(JobScript.list).out, as: UTF8.self)))
    }

    func testJobLifecycle() throws {
        XCTAssertEqual(try list(), [])
        XCTAssertNil(JobScript.start(id: "../x", command: "true"))
        XCTAssertNil(JobScript.start(id: "abc", command: "  "))

        let quick = JobScript.newID()
        XCTAssertTrue(JobScript.isValidID(quick))
        let started = try sh(try XCTUnwrap(JobScript.start(id: quick, command: "echo 'it''s' \"$HOME\" | tr a-z A-Z\nexit 3")))
        XCTAssertTrue(String(decoding: started.out, as: UTF8.self).contains("SOLEIL-JOB-STARTED"))

        let slow = JobScript.newID()
        try sh(try XCTUnwrap(JobScript.start(id: slow, command: "echo begin; sleep 30; echo never")))

        var jobs: [RemoteJob] = []
        for _ in 0..<50 {
            jobs = try list()
            if jobs.first(where: { $0.id == quick })?.state == .done,
               jobs.first(where: { $0.id == slow })?.outputSize ?? 0 > 0 { break }
            Thread.sleep(forTimeInterval: 0.1)
        }
        let done = try XCTUnwrap(jobs.first { $0.id == quick })
        XCTAssertEqual(done.state, .done)
        XCTAssertEqual(done.exitStatus, 3)
        XCTAssertFalse(done.succeeded)
        XCTAssertEqual(done.title, "echo 'it''s' \"$HOME\" | tr a-z A-Z")
        XCTAssertNotNil(done.started)
        let output = try sh(try XCTUnwrap(JobScript.output(id: quick, lines: 10))).out
        XCTAssertEqual(String(decoding: output, as: UTF8.self), "ITS " + home.path.uppercased() + "\n")

        let running = try XCTUnwrap(jobs.first { $0.id == slow })
        XCTAssertEqual(running.state, .running)
        XCTAssertGreaterThan(running.pid, 0)
        // A running job is not removed.
        XCTAssertEqual(try sh(try XCTUnwrap(JobScript.remove(id: slow))).status, 5)

        let stopped = try sh(try XCTUnwrap(JobScript.stop(id: slow)))
        XCTAssertTrue(String(decoding: stopped.out, as: UTF8.self).contains("SOLEIL-JOB-STOPPED"))
        XCTAssertEqual(try list().first { $0.id == slow }?.state, .stopped)
        XCTAssertEqual(kill(pid_t(running.pid), 0), -1, "the job's process is gone")

        XCTAssertEqual(try sh(try XCTUnwrap(JobScript.remove(id: slow))).status, 0)
        XCTAssertEqual(try sh(try XCTUnwrap(JobScript.remove(id: quick))).status, 0)
        XCTAssertEqual(try list(), [])
    }

    /// `SOLEIL_LIVE_JOBS_HOST=<ssh alias> swift test --filter testJobLifecycleOnLiveHost`
    func testJobLifecycleOnLiveHost() throws {
        guard let host = ProcessInfo.processInfo.environment["SOLEIL_LIVE_JOBS_HOST"] else {
            throw XCTSkip("set SOLEIL_LIVE_JOBS_HOST to run against a real host")
        }
        liveHost = host
        let before = try list().map(\.id)
        let id = JobScript.newID()
        try sh(try XCTUnwrap(JobScript.start(id: id, command: "echo begin; sleep 30; echo never")))
        Thread.sleep(forTimeInterval: 1.5)
        let job = try XCTUnwrap(try list().first { $0.id == id })
        XCTAssertEqual(job.state, .running)
        XCTAssertEqual(String(decoding: try sh(try XCTUnwrap(JobScript.output(id: id, lines: 5))).out, as: UTF8.self), "begin\n")
        XCTAssertTrue(String(decoding: try sh(try XCTUnwrap(JobScript.stop(id: id))).out, as: UTF8.self).contains("STOPPED"))
        XCTAssertEqual(try list().first { $0.id == id }?.state, .stopped)
        let alive = try sh("kill -0 \(job.pid) 2>/dev/null && echo alive || echo gone; pgrep -f 'sleep 30' -u $(id -u) -P \(job.pid) || true")
        XCTAssertTrue(String(decoding: alive.out, as: UTF8.self).hasPrefix("gone"))
        XCTAssertEqual(try sh(try XCTUnwrap(JobScript.remove(id: id))).status, 0)
        XCTAssertEqual(try list().map(\.id), before)
        if before.isEmpty { try sh("rmdir \"$HOME/.soleil/jobs\" \"$HOME/.soleil\" 2>/dev/null; true") }
    }

    func testJobListParsing() {
        let text = """
        noise
        SOLEIL-JOBS-V1
        SOLEIL-JOB abc123 lost 42 1700000000 0 - 0 run  two  spaces
        SOLEIL-JOB ../bad done 1 1 1 0 0 x
        """
        let jobs = JobScript.parseList(text)
        XCTAssertEqual(jobs?.count, 1)
        XCTAssertEqual(jobs?.first?.state, .lost)
        XCTAssertNil(jobs?.first?.exitStatus)
        XCTAssertNil(jobs?.first?.ended)
        XCTAssertEqual(jobs?.first?.title, "run  two  spaces")
        XCTAssertNil(JobScript.parseList("nothing"))
    }

    func testTailScriptResolvesHomeAndHasNoQuotes() throws {
        XCTAssertNil(LogTailScript.follow(path: "relative.log"))
        XCTAssertNil(LogTailScript.follow(path: "/a\nb"))
        let weird = "it's \\ \"odd\" $x.log"
        let file = home.appendingPathComponent(weird)
        try "one\ntwo\nthree\n".write(to: file, atomically: true, encoding: .utf8)
        let script = try XCTUnwrap(LogTailScript.follow(path: "~/" + weird, lines: 2))
        XCTAssertFalse(script.source.contains("'"))
        XCTAssertFalse(script.source.contains("\\"))
        // Run the script with tail replaced by a one-shot read (tail -F never ends).
        let once = script.source.replacingOccurrences(of: "exec tail -n 2 -F", with: "exec tail -n 2")
        let result = try sh(once)
        XCTAssertEqual(String(decoding: result.out, as: UTF8.self), "two\nthree\n")
    }

    func testActivityLogAppendPruneAndExport() throws {
        let log = ActivityLog(base: home)
        let old = ActivityRecord(time: Date().addingTimeInterval(-200 * 86_400), area: .files, host: "a",
                                 action: "删除", detail: "/x")
        log.append(old)
        log.append(ActivityRecord(area: .jobs, host: "arch", action: "开始后台任务", detail: "make\nmake install"))
        log.append(ActivityRecord(area: .agent, host: "arch", action: "运行", detail: "=SUM(A1), \"q\"", ok: false,
                                  actor: "claude-code"))
        XCTAssertEqual(log.load().count, 3)
        let attributes = try FileManager.default.attributesOfItem(atPath: log.url.path)
        XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        XCTAssertEqual(log.load()[1].detail, "make ⏎ make install")

        log.prune()
        let kept = log.load()
        XCTAssertEqual(kept.map(\.action), ["开始后台任务", "运行"])

        let csv = ActivityLog.csv(kept)
        XCTAssertTrue(csv.hasPrefix("时间,类别,主机,操作,详情,结果,执行者\r\n"))
        XCTAssertTrue(csv.contains(",后台任务,arch,开始后台任务,make ⏎ make install,成功,用户\r\n"))
        XCTAssertTrue(csv.contains("\"'=SUM(A1), \"\"q\"\"\",失败,claude-code"))
        let json = try JSONSerialization.jsonObject(with: ActivityLog.json(kept)) as? [[String: Any]]
        XCTAssertEqual(json?.count, 2)

        XCTAssertEqual(ActivityRecord(area: .hosts, host: "h", action: "a", detail: String(repeating: "x", count: 500))
            .detail.count, 300)
        log.clear()
        XCTAssertEqual(log.load(), [])
    }

    func testAgentToolParsing() {
        XCTAssertEqual(Set(SSHAgentTools.tools.map(\.name)).count, SSHAgentTools.tools.count)
        func parse(_ name: String, _ args: [String: MCPJSON]) -> SSHAgentTools.Request? {
            try? SSHAgentTools.parse(name, args).get()
        }
        XCTAssertEqual(parse("ssh_run", ["alias": "arch", "command": "uptime"]),
                       .run(alias: "arch", command: "uptime", timeout: 60))
        XCTAssertNil(parse("ssh_run", ["alias": "arch", "command": "uptime", "timeout_seconds": 301]))
        XCTAssertNil(parse("ssh_run", ["command": "uptime"]))
        XCTAssertNil(parse("ssh_read_file", ["alias": "arch", "path": "etc/passwd"]))
        XCTAssertEqual(parse("ssh_read_file", ["alias": "arch", "path": "~/a"]),
                       .readFile(alias: "arch", path: "~/a", maxBytes: 262_144))
        XCTAssertNil(parse("ssh_write_file", ["alias": "arch", "path": "~", "content": "x"]))
        XCTAssertEqual(parse("ssh_write_file", ["alias": "arch", "path": "/tmp/a", "content": "x", "mode": "append"]),
                       .writeFile(alias: "arch", path: "/tmp/a", content: "x", mode: .append))
        XCTAssertNil(parse("container_action", ["alias": "a", "container": "x;rm", "action": "stop"]))
        XCTAssertNil(parse("container_action", ["alias": "a", "container": "web", "action": "kill"]))
        XCTAssertEqual(parse("container_action", ["alias": "a", "container": "web", "action": "restart"]),
                       .containerAction(alias: "a", container: "web", action: .restart))
        XCTAssertNil(parse("tunnel_set", ["tunnel_id": "t", "running": "yes"]))
        XCTAssertNil(parse("job_output", ["alias": "a", "job_id": "../x"]))

        XCTAssertTrue(SSHAgentTools.Request.run(alias: "a", command: "x", timeout: 1).isOperation)
        XCTAssertTrue(SSHAgentTools.Request.setTunnel(id: "t", running: false).isOperation)
        XCTAssertFalse(SSHAgentTools.Request.readFile(alias: "a", path: "/x", maxBytes: 1).isOperation)
        XCTAssertFalse(SSHAgentTools.Request.jobOutput(alias: "a", id: "abc", lines: 1).isOperation)
    }

    func testAgentFileScripts() throws {
        let content = "line 1\nit's \\ \"quoted\" ünïcode\n" + String(repeating: "x", count: 300)
        let create = SSHAgentTools.writeFileScript("~/notes/a.txt", content: content, mode: .create)
        XCTAssertNotEqual(try sh(create).status, 0, "the folder does not exist")
        try FileManager.default.createDirectory(at: home.appendingPathComponent("notes"), withIntermediateDirectories: true)
        XCTAssertEqual(try sh(create).status, 0)
        XCTAssertEqual(try String(contentsOf: home.appendingPathComponent("notes/a.txt"), encoding: .utf8), content)
        XCTAssertEqual(try sh(create).status, 5, "create refuses an existing file")

        XCTAssertEqual(try sh(SSHAgentTools.writeFileScript("~/notes/a.txt", content: "new", mode: .overwrite)).status, 0)
        XCTAssertEqual(try sh(SSHAgentTools.writeFileScript("~/notes/a.txt", content: "+more", mode: .append)).status, 0)
        XCTAssertEqual(try String(contentsOf: home.appendingPathComponent("notes/a.txt"), encoding: .utf8), "new+more")

        let read = try sh(SSHAgentTools.readFileScript("~/notes/a.txt", maxBytes: 4))
        XCTAssertEqual(read.status, 0)
        let parsed = try XCTUnwrap(SSHAgentTools.parseRead(read.out))
        XCTAssertEqual(parsed.size, 8)
        XCTAssertEqual(parsed.bytes, Data("new+".utf8))
        XCTAssertEqual(try sh(SSHAgentTools.readFileScript("~/notes", maxBytes: 4)).status, 4)

        let listing = try sh(SSHAgentTools.listDirectoryScript("~/notes"))
        XCTAssertTrue(String(decoding: listing.out, as: UTF8.self).contains("a.txt"))

        let run = try sh(SSHAgentTools.runScript("pwd; echo oops >&2; exit 7"))
        XCTAssertEqual(run.status, 7)
        XCTAssertEqual(String(decoding: run.out, as: UTF8.self), home.path + "\noops\n")

        // A stopped command ends with everything it started.
        let token = JobScript.newID()
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-s"]
        process.environment = ["HOME": home.path, "PATH": "/usr/bin:/bin"]
        let input = Pipe()
        process.standardInput = input
        process.standardOutput = FileHandle.nullDevice
        try process.run()
        input.fileHandleForWriting.write(Data(SSHAgentTools.runScript("sleep 37 | cat; sleep 38", token: token).utf8))
        try input.fileHandleForWriting.close()
        let pidFile = home.appendingPathComponent(".soleil/run/\(token)")
        for _ in 0..<50 where !FileManager.default.fileExists(atPath: pidFile.path) { Thread.sleep(forTimeInterval: 0.05) }
        XCTAssertEqual(try String(contentsOf: pidFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
                       String(process.processIdentifier))
        Thread.sleep(forTimeInterval: 0.3)
        XCTAssertEqual(try sh(try XCTUnwrap(SSHAgentTools.stopRunScript(token: token))).status, 0)
        process.waitUntilExit()
        let left = try sh("pgrep -f 'sleep 37' || echo none")
        XCTAssertEqual(String(decoding: left.out, as: UTF8.self), "none\n")
        XCTAssertFalse(FileManager.default.fileExists(atPath: pidFile.path))

        let clipped = SSHAgentTools.clippedOutput(Data("abcdef".utf8), limit: 3)
        XCTAssertEqual(clipped.text, "def")
        XCTAssertTrue(clipped.truncated)
    }

    func testRememberedAgents() throws {
        var agents = RememberedAgents()
        let identity = AgentIdentity(name: "claude-code", executable: "/usr/local/bin/claude")
        XCTAssertFalse(agents.contains(identity))
        XCTAssertFalse(agents.contains(nil))
        agents.remember(identity)
        agents.remember(identity)
        XCTAssertEqual(agents.entries.count, 1)
        XCTAssertTrue(agents.contains(identity))
        XCTAssertFalse(agents.contains(AgentIdentity(name: "other", executable: "/usr/local/bin/claude")))
        agents.forget(identity)
        XCTAssertFalse(agents.contains(identity))

        // This test process was started by something: its identity resolves to a real executable.
        let mine = AgentIdentity.of(bridgePID: getpid(), clientName: "test")
        XCTAssertNotNil(mine)
        XCTAssertTrue(FileManager.default.fileExists(atPath: mine?.executable ?? ""))
    }
}
