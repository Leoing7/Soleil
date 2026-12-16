import Foundation
import Testing
@testable import SSHDeckCore

struct SoleilTests {
    private func device(_ count: Int = 1) throws -> DesktopDevice {
        let apps = (0..<count).map { ["id": "a\($0)", "name": "表格", "program": "||sheet", "args": "/readonly"] }
        let fields: [String: Any] = ["name": "工作站", "host": "127.0.0.1", "id": "work",
                                     "route": ["kind": "ssh", "hostId": "edge"], "apps": apps, "savePassword": true]
        return try JSONDecoder().decode(DesktopDevice.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    @Test func upgrade070RetainsStateAndCredentialReferences() async throws {
        let file = URL.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let vault = MemoryVault()
        let marker = UUID().uuidString
        vault.write(Data(marker.utf8), for: "reference")
        let old = """
        {"config":{"hosts":[{"id":"edge","host":"127.0.0.1","env":"prod"}],
        "tunnels":[{"id":"local","hostId":"edge","type":"local","bindPort":19192}],
        "knownHosts":{"127.0.0.1:22":{"type":"ssh-ed25519","key":"fixture"}},
        "notebook":[{"id":"note","kind":"note","title":"保留"}]},"credentials":{"h:edge:password":"reference"}}
        """
        try Data(old.utf8).write(to: file)
        let config = try DeckConfiguration(file: file, vault: vault)
        let snapshot = await config.snapshot()
        #expect(snapshot.devices.isEmpty)
        #expect(snapshot.knownHosts.count == 1 && snapshot.tunnels.count == 1)
        #expect(snapshot.notebook.first?.title == "保留" && snapshot.hosts.first?.env == "prod")
        try await config.saveDevice(device(), password: marker)
        let reopened = try DeckConfiguration(file: file, vault: vault)
        var restored = await reopened.snapshot()
        #expect(restored.devices.count == 1)
        restored.devices = []
        #expect(restored == snapshot)
        let persisted = try String(contentsOf: file, encoding: .utf8)
        #expect(!persisted.contains(marker))
        let hostMatches = try await reopened.credential(.password, for: "edge") == marker
        let deviceMatches = try await reopened.devicePassword("work") == marker
        #expect(hostMatches && deviceMatches)
    }

    @Test func deviceLimitsAndIdentity() async throws {
        let config = try DeckConfiguration(vault: MemoryVault())
        try await config.saveHost(.init(id: "edge", host: "127.0.0.1"))
        var d = try device(100)
        #expect(d.apps.count == 100)
        #expect(throws: DeviceError.appLimit) { try device(101) }
        try await config.saveDevice(d, password: UUID().uuidString)
        await #expect(throws: ConfigError.hostInUse) { try await config.deleteHost("edge") }
        d.name = "新名称"
        try await config.saveDevice(d)
        #expect(await config.hasDevicePassword(d.id))
        for index in 0..<4 {
            try await config.saveDevice(d, password: UUID().uuidString)
            switch index {
            case 0: d.host = "localhost"
            case 1: d.port += 1
            case 2: d.username = "tester"
            default: d.route = .init(kind: "direct")
            }
            try await config.saveDevice(d)
            #expect(await !config.hasDevicePassword(d.id))
        }
        try await config.saveDevice(d, password: UUID().uuidString)
        try await config.deleteDevice(d.id)
        #expect(await !config.hasDevicePassword(d.id))
        try await config.deleteHost("edge")
    }

    @Test func rdpDesktopAndRemoteAppArePasswordFree() throws {
        var d = try device()
        #expect(throws: DeviceError.self) { try RdpProfile.render(d) }
        let app = try RdpProfile.render(d, localPort: 13456, appID: "a0")
        #expect(app.contains("full address:s:127.0.0.1:13456"))
        #expect(app.contains("remoteapplicationmode:i:1") && app.contains("remoteapplicationcmdline:s:/readonly"))
        #expect(app.contains("remoteapplicationprogram:s:||sheet") && app.contains("remoteapplicationname:s:表格"))
        d.route = .init(kind: "direct")
        d.host = "::1"
        let full = try RdpProfile.render(d)
        #expect(full.contains("full address:s:[::1]:3389") && !full.contains("remoteapplication"))
        #expect(!(app + full).lowercased().contains("password"))
        for ch in ["\r", "\n", "\0", "\t", "\u{7f}", "\u{0085}", "\u{2028}"] {
            var bad = d
            bad.username += ch + "password 51:b:abc"
            #expect(throws: DeviceError.self) { try RdpProfile.render(bad) }
            bad = d
            bad.apps[0].args += ch
            #expect(throws: DeviceError.self) { try RdpProfile.render(bad, appID: "a0") }
        }
    }

    @Test func wakePacketIsSixPlusSixteenCopies() throws {
        let packet = try WakeOnLAN.packet("00:a1:b2:c3:d4:EF")
        #expect(packet.count == 102 && packet.prefix(6) == Data(repeating: 255, count: 6))
        for offset in stride(from: 6, to: 102, by: 6) {
            #expect(packet[offset..<(offset + 6)] == Data([0, 161, 178, 195, 212, 239]))
        }
        #expect(try packet == WakeOnLAN.packet("00-A1-B2-C3-D4-EF"))
        for bad in ["001122334455", "00:11:22:33:44", "00:11:22:33:44:GG", "00:11:22:33:44:55\n"] {
            #expect(throws: DeviceError.badMAC) { try WakeOnLAN.packet(bad) }
        }
    }

    @Test func trafficTracksIndependentPeaksAndIdleSeconds() {
        let meter = ForwardTraffic()
        let a = meter.open(from: "a", to: "b", at: 0)
        let b = meter.open(from: "c", to: "d", at: 0)
        meter.record(a, down: 90, up: 1, at: 0)
        meter.record(b, down: 10, up: 3, at: 0)
        let first = meter.snapshot(at: 1)
        #expect(first.active == 2 && first.conns[0].id == a && first.conns[0].rateDown == 90)
        meter.end(a)
        meter.record(b, down: 4, up: 50, at: 1)
        let second = meter.snapshot(at: 2)
        #expect(second.peak == TrafficBytes(down: 100, up: 50))
        #expect(second.rate == TrafficBytes(down: 4, up: 50))
        #expect(second.session == TrafficBytes(down: 104, up: 54))
        #expect(second.active == 1 && second.conns[0].up == 53)
        let later = meter.snapshot(at: 61)
        #expect(later.series.count == 60 && later.rate == TrafficBytes() && later.peak.down == 4)
        #expect(meter.snapshot(at: 121).peak == TrafficBytes())
        meter.stop()
        meter.record(b, down: 9, at: 122)
        let stopped = meter.snapshot(at: 123)
        #expect(stopped.status == "stopped" && stopped.active == 0 && stopped.series.isEmpty)
        #expect(stopped.session == TrafficBytes() && stopped.rate == TrafficBytes())
    }

    @Test func linuxRootProtectionAndRevalidation() throws {
        let disks = try ServerDisks.parse(#"""
        SOLEIL-DISKS-V1 linux
        @@df
        /dev/sda1 100 80 20 80% /
        @@lsblk
        NAME="/dev/sda1" FSTYPE="ext4" MOUNTPOINT="/" RM="1"
        NAME="/dev/sdb1" FSTYPE="ext4" LABEL="Work\x20USB" MOUNTPOINT="/media/share" HOTPLUG="1"
        NAME="/dev/sdc1" FSTYPE="exfat" MOUNTPOINT=""
        NAME="/dev/sdd1" FSTYPE="ext4" MOUNTPOINT="/srv"
        """#)
        #expect(disks.count == 4 && disks[0].available == 20480)
        #expect(disks[0].release == nil && !disks[0].canMount)
        #expect(disks.first { $0.device == "/dev/sdd1" }?.release == nil)
        #expect(disks.first { $0.name == "Work USB" }?.release?.action == "eject")
        func action(_ target: String, _ verb: String = "eject", _ ok: Bool = true) throws -> String {
            try ServerDisks.command(action: verb, target: target, confirmed: ok, disks: disks)
        }
        #expect(throws: ServerDisks.Failure.confirmation) { try action("/dev/sdb1", "eject", false) }
        for name in ["/dev/sda1", "/dev/sdc1", "/dev/missing"] {
            #expect(throws: ServerDisks.Failure.stale) { try action(name) }
        }
        #expect(try action("/dev/sdc1", "mount", false).contains("udisksctl mount"))
        for bad in ["", " ", "/", "/Volumes/x y", "/dev/x\n", "/dev/x;", "/dev/x|", "/dev/../foo", "/dev/x$(id)"] {
            #expect(throws: ServerDisks.Failure.invalid) { try action(bad) }
        }
        let fallback = try ServerDisks.parse("SOLEIL-DISKS-V1 linux\n@@df\n/dev/sda1 100 80 20 80% /")
        #expect(fallback.first?.kind == "system" && fallback.first?.release == nil)
    }

    @Test func macPhysicalRootAndSiblingVolumes() throws {
        let disks = try ServerDisks.parse("""
        SOLEIL-DISKS-V1 darwin
        @@df
        /dev/disk3s1s1 100 80 20 80% /
        /dev/disk0s2 100 80 20 80% /Volumes/Boot
        /dev/disk4s1 100 80 20 80% /Volumes/Photos
        /dev/disk4s2 100 80 20 80% /Volumes/Video
        @@external
        {"AllDisksAndPartitions":[{"DeviceIdentifier":"disk3","APFSPhysicalStores":[{"DeviceIdentifier":"disk0s2"}]},
        {"DeviceIdentifier":"disk4","Partitions":[{"DeviceIdentifier":"disk4s1","MountPoint":"/Volumes/Photos"},
        {"DeviceIdentifier":"disk4s2","MountPoint":"/Volumes/Video"},{"DeviceIdentifier":"disk4s3","VolumeName":"Backup"}]}]}
        """)
        #expect(disks[0].kind == "system" && disks[0].release == nil)
        #expect(!disks.contains { $0.name == "Boot" })
        #expect(disks.first { $0.name == "Backup" }?.canMount == true)
        #expect(disks.first { $0.name == "Photos" }?.alsoEjects == ["Video"])
        let cmd = try ServerDisks.command(action: "eject", target: "disk4", confirmed: true, disks: disks)
        #expect(cmd.contains("diskutil eject 'disk4'"))
    }

    @Test func snippetImportExportAndOneShotPreview() async throws {
        let input = """
        Host *
          Include ignored
        Host edge
          HostName=127.0.0.1
          User tester
          Port 2200
          IdentityFile ignored
        Host db
          HostName ::1
          ProxyJump edge
          ProxyCommand ignored
          LocalForward 2345 [::1]:22
          RemoteForward *:2022 localhost:80
        """
        let config = try DeckConfiguration(vault: MemoryVault())
        let marker = UUID().uuidString
        try await config.saveHost(.init(id: "old", name: "edge", host: "localhost"), secrets: [.password: marker])
        var previews = SSHConfigSnippet.Previews()
        let first = try previews.preview(input)
        #expect(first.hosts == 2 && first.tunnels == 2 && first.ignored == 4)
        #expect(!first.text.contains("ignored"))
        let data = try previews.consume(first.token)
        #expect(throws: SSHConfigSnippet.Failure.expired) { try previews.consume(first.token) }
        let counts = try await config.importSnippet(data)
        #expect(counts.hosts == 2 && counts.tunnels == 2)
        let snapshot = await config.snapshot()
        #expect(snapshot.hosts.map(\.name) == ["edge", "edge-2", "db"])
        #expect(snapshot.hosts.last?.jumpHostId == snapshot.hosts[1].id)
        let restricted = try SSHConfigSnippet.export(snapshot, authenticated: [snapshot.tunnels[0].id])
        #expect(restricted.omitted == 1 && !restricted.text.contains("LocalForward"))
        let output = try await config.exportSnippet()
        #expect(output.omitted == 0 && !output.text.contains(marker))
        #expect(output.text.contains("ProxyJump edge-2") && output.text.contains("RemoteForward *:2022 localhost:80"))
        #expect(try SSHConfigSnippet(output.text).tunnels.count == 2)
        let expired = try previews.preview(input)
        #expect(throws: SSHConfigSnippet.Failure.expired) { try previews.consume(expired.token, now: .now.advanced(by: .seconds(91))) }
        let cleared = try previews.preview(input)
        previews.clear()
        #expect(throws: SSHConfigSnippet.Failure.expired) { try previews.consume(cleared.token) }
        for bad in ["ProxyJump db", "LocalForward *:9000 db:22", "User a\nPassword invalid", "HostName x\u{0}"] {
            #expect(throws: (any Error).self) { try SSHConfigSnippet("Host db\n" + bad) }
        }
    }
}
