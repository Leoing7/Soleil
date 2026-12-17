import Foundation
import XCTest
@testable import SoleilCore

final class NearbyDevicesTests: XCTestCase {
    func testMergesServicesPortsAndMACPerMachine() throws {
        var list = NearbyDeviceList()
        // The scan finds the IP first; Bonjour later names it.
        list.addOpenPort(3389, at: "192.168.50.198")
        list.addBonjour(instance: "maple的Mac Mini", type: "_ssh._tcp.", host: "mini.local.",
                        addresses: ["192.168.50.198"], port: 22)
        list.addBonjour(instance: "maple的Mac Mini", type: "_rfb._tcp", host: "mini.local.",
                        addresses: ["192.168.50.198"], port: 5900)
        list.addBonjour(instance: "WANG-CT", type: "_device-info._tcp", host: nil, model: "MacSamba")
        list.addBonjour(instance: "WANG-CT", type: "_smb._tcp", host: "lab-pc.local", addresses: ["192.168.50.20"],
                        port: 445)
        let mac = try XCTUnwrap(MACAddress(parsing: "a4:fc:14:00:12:9e"))
        list.setMAC(mac, for: "192.168.50.198")

        XCTAssertEqual(list.devices.count, 2)
        let mini = list.devices[0]
        XCTAssertEqual(mini.name, "maple的Mac Mini")
        XCTAssertEqual(mini.localHost, "mini.local")
        XCTAssertEqual(mini.address, "mini.local")
        XCTAssertEqual(mini.sortedServices, [.remoteDesktop, .ssh, .screenSharing])
        XCTAssertEqual(mini.rdpPort, 3389)
        XCTAssertEqual(mini.sshPort, 22)
        XCTAssertEqual(mini.mac, mac)
        XCTAssertEqual(mini.modelTitle, "Mac mini")
        XCTAssertEqual(mini.iconID, "macmini")
        XCTAssertEqual(mini.system, .macOS)

        let nas = list.devices[1]
        XCTAssertEqual(nas.modelTitle, "Samba 文件服务器")
        XCTAssertEqual(nas.sortedServices, [.fileSharing])
        XCTAssertNil(nas.system)
    }

    func testFoldsTwoRowsWhenBonjourResolvesToAScannedAddress() {
        var list = NearbyDeviceList()
        list.addBonjour(instance: "Studio", type: "_device-info._tcp", host: nil, model: "Mac13,1")
        list.addOpenPort(22, at: "10.0.0.7")
        XCTAssertEqual(list.devices.count, 2)
        list.addBonjour(instance: "Studio", type: "_ssh._tcp", host: "Studio.local", addresses: ["10.0.0.7"], port: 22)
        XCTAssertEqual(list.devices.count, 1)
        XCTAssertEqual(list.devices[0].name, "Studio")
        XCTAssertEqual(list.devices[0].modelTitle, "Mac Studio")
        XCTAssertEqual(list.devices[0].iconID, "macstudio")
        // A scan-only 3389 host is probably Windows.
        list.addOpenPort(3389, at: "10.0.0.9")
        XCTAssertEqual(list.devices[1].system, .windows)
        XCTAssertEqual(list.devices[1].iconID, "pc")
        XCTAssertEqual(list.devices[1].name, "10.0.0.9")
    }

    func testDraftProfileAndSavedCheck() throws {
        var list = NearbyDeviceList()
        list.addBonjour(instance: "Leo's MacBook Pro", type: "_ssh._tcp", host: "Leos-MBP.local.",
                        addresses: ["10.0.0.5"], port: 2222)
        list.addOpenPort(3389, at: "10.0.0.5")
        list.setMAC(try XCTUnwrap(MACAddress(parsing: "00:11:22:33:44:55")), for: "10.0.0.5")
        let device = list.devices[0]
        let profile = device.draftProfile()
        XCTAssertEqual(profile.name, "Leo's MacBook Pro")
        XCTAssertEqual(profile.host, "Leos-MBP.local")
        XCTAssertEqual(profile.port, 3389)
        XCTAssertEqual(profile.tunnel.host, "Leos-MBP.local")
        XCTAssertEqual(profile.tunnel.port, 2222)
        XCTAssertFalse(profile.tunnel.enabled)
        XCTAssertEqual(profile.tunnel.username, "")
        XCTAssertEqual(profile.iconID, "laptop")
        XCTAssertEqual(profile.wake.macAddress, device.mac)

        XCTAssertFalse(device.isSaved(in: [ConnectionProfile(host: "other.local")]))
        XCTAssertTrue(device.isSaved(in: [ConnectionProfile(host: "leos-mbp.local.")]))
        XCTAssertTrue(device.isSaved(in: [ConnectionProfile(host: "10.0.0.5")]))
        var byMAC = ConnectionProfile(host: "vpn.example.com")
        byMAC.wake.mac = "00-11-22-33-44-55"
        XCTAssertTrue(device.isSaved(in: [byMAC]))
    }

    func testScanStaysInsideTheSlash24() throws {
        let address = try XCTUnwrap(IPv4Address(parsing: "192.168.50.42"))
        let hosts = SubnetScan.hosts(address: address, netmask: try XCTUnwrap(IPv4Address(parsing: "255.255.0.0")))
        XCTAssertEqual(hosts.count, 253)
        XCTAssertEqual(hosts.first?.description, "192.168.50.1")
        XCTAssertEqual(hosts.last?.description, "192.168.50.254")
        XCTAssertFalse(hosts.contains(address))
        let small = SubnetScan.hosts(address: address, netmask: try XCTUnwrap(IPv4Address(parsing: "255.255.255.248")))
        XCTAssertEqual(small.map(\.description), ["192.168.50.41", "192.168.50.43", "192.168.50.44",
                                                  "192.168.50.45", "192.168.50.46"])
        XCTAssertEqual(SubnetScan.ports, [3389, 22])
        XCTAssertEqual(SubnetScan.concurrency, 64)
    }

    /// `SOLEIL_LIVE_BONJOUR="<instance name>"` resolves that `_ssh._tcp` service on this network.
    func testLiveBonjourResolve() async throws {
        guard let name = ProcessInfo.processInfo.environment["SOLEIL_LIVE_BONJOUR"] else {
            throw XCTSkip("set SOLEIL_LIVE_BONJOUR to an _ssh._tcp instance name")
        }
        let service = await BonjourResolver.resolve(name: name, type: "_ssh._tcp")
        let resolved = try XCTUnwrap(service)
        XCTAssertTrue(resolved.host.hasSuffix(".local."), resolved.host)
        XCTAssertEqual(resolved.port, 22)
        let addresses = await BonjourResolver.ipv4Addresses(of: resolved.host)
        XCTAssertFalse(addresses.isEmpty)
        print("LIVE", resolved.host, addresses, SubnetScan.targets().count)
    }

    func testServiceTypes() {
        XCTAssertEqual(NearbyService(bonjourType: "_sftp-ssh._tcp."), .ssh)
        XCTAssertEqual(NearbyService(bonjourType: "_rdp._tcp"), .remoteDesktop)
        XCTAssertNil(NearbyService(bonjourType: "_device-info._tcp"))
        XCTAssertTrue(NearbyService.bonjourTypes.contains("_rdp._tcp"))
    }
}
