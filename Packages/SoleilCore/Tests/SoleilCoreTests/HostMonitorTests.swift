import Foundation
import Testing
@testable import SoleilCore

@Suite struct HostMonitorTests {
    @Test func parsesLinuxSnapshotAndCPU() throws {
        let text = """
        noise from a profile script
        SOLEIL-MON-V1
        os\tLinux\t5.15.0\tlab-pc
        uptime\t990322
        ncpu\t20
        cpumodel\tIntel i7
        load\t0.29\t0.40\t0.42
        cpu\t1000\t800
        mem\t33452511232\t4376412160\t2147479552\t94208
        net\teno2\t100\t200
        disk\t/home/wang/my disk\t1000\t250
        gpu\t0\tGPU-7a\tNVIDIA GeForce RTX 4090 D\t35\t1522\t24564\t30\t[N/A]
        gpuproc\tGPU-7a\t2566530\t1154\twang\t3f2a9c1d00ab\tpython -m train
        proc\t12\t99.5\t1048576\troot\t/usr/bin/x --flag
        """
        let first = try #require(HostMonitorScript.parse(text))
        #expect(first.system == "Linux" && first.hostname == "lab-pc" && first.cpuCount == 20)
        #expect(first.load == [0.29, 0.40, 0.42])
        #expect(first.disks == [.init(mount: "/home/wang/my disk", size: 1000, used: 250)])
        #expect(first.gpus.first?.power == nil && first.gpus.first?.memoryTotal == 24564)
        #expect(first.gpuProcesses.first?.container == "3f2a9c1d00ab")
        #expect(first.processes.first?.command == "/usr/bin/x --flag")
        var second = first
        second.cpuTotal = 2000
        second.cpuIdle = 1550
        #expect(second.cpuUsage(since: first) == 25)
        #expect(first.cpuUsage(since: nil) == nil)
        #expect(HostMonitorScript.parse("nothing") == nil)
    }

    @Test func windowsScriptFitsCommandLine() {
        #expect(HostMonitorScript.windows.command.count <= RemoteScript.maximumCommandLength)
    }

    @Test func posixScriptRunsHere() throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-s"]
        let input = Pipe(), output = Pipe()
        process.standardInput = input
        process.standardOutput = output
        try process.run()
        input.fileHandleForWriting.write(Data(HostMonitorScript.posix.utf8))
        try input.fileHandleForWriting.close()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        let snapshot = try #require(HostMonitorScript.parse(String(decoding: data, as: UTF8.self)))
        #expect(snapshot.system == "Darwin")
        #expect((snapshot.uptime ?? 0) > 0 && (snapshot.uptime ?? .max) < 10 * 365 * 86400)
        #expect(snapshot.memoryTotal ?? 0 > 0 && !snapshot.disks.isEmpty && !snapshot.processes.isEmpty)
    }

    @Test func diskUsage() throws {
        let text = "/srv\n900\t.\n500\t./data\n300\t./my logs\n"
        let parsed = try #require(DiskUsageScript.parse(text))
        #expect(parsed.folder == "/srv")
        #expect(parsed.entries.map(\.path) == ["/srv/data", "/srv/my logs"])
        #expect(parsed.entries.first?.bytes == Int64(512_000))
        #expect(DiskUsageScript.total(text) == Int64(921_600))
        #expect(!DiskUsageScript.script.source.contains("'") && !DiskUsageScript.script.source.contains("\\"))
    }

    @Test func containers() throws {
        let id = String(repeating: "ab", count: 32)
        let text = """
        SOLEIL-CTR-V1 ready sudo -n docker
        \(id)\tweb\tnginx:1\trunning\tUp 2 hours\t0.0.0.0:8080->80/tcp, :::8080->80/tcp, 443/tcp
        addr\t\(id)\t172.17.0.2 
        """
        let list = try #require(ContainerScript.parse(text))
        #expect(list.availability == .ready && list.usesSudo)
        let web = try #require(list.containers.first)
        #expect(web.shortID == "abababababab" && web.isRunning && web.addresses == ["172.17.0.2"])
        #expect(web.ports == [.init(hostPort: 8080, containerPort: 80, proto: "tcp"), .init(hostPort: nil, containerPort: 443, proto: "tcp")])
        #expect(ContainerScript.parse("SOLEIL-CTR-V1 none")?.availability == ContainerList.Availability.none)
        #expect(ContainerScript.action(.stop, container: "web; rm -rf /") == nil)
        #expect(ContainerScript.action(.stop, container: "-x") == nil)
        #expect(ContainerScript.action(.restart, container: "web")?.hasSuffix("$run restart web\n") == true)
        let exec = try #require(ContainerScript.execCommand(runtime: "sudo -n docker", container: "web"))
        #expect(exec.contains("sudo docker exec -it web"))
        #expect(ContainerScript.execCommand(runtime: "rm", container: "web") == nil)
    }
}
