import Darwin
import SSHDeckCore
import SwiftUI
import UIKit

struct RdpHandoff: Identifiable {
    private static let directory = URL.temporaryDirectory.appendingPathComponent("soleil-rdp", isDirectory: true)
    let id = UUID()
    let deviceID: String
    let file: URL

    init(device: DesktopDevice, port: Int?, program: String?) throws {
        let profile = try RdpProfile.render(device, localPort: port, appID: program)
        deviceID = device.id
        try FileManager.default.createDirectory(at: Self.directory, withIntermediateDirectories: true)
        file = Self.directory.appendingPathComponent("Soleil-" + id.uuidString.prefix(8)).appendingPathExtension("rdp")
        try Data(profile.utf8).write(to: file, options: [.atomic, .completeFileProtection])
    }

    static func clean() {
        guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        else { return }
        for file in files where file.pathExtension == "rdp" { try? FileManager.default.removeItem(at: file) }
    }
}

struct RdpShareSheet: UIViewControllerRepresentable {
    let handoff: RdpHandoff
    @Environment(\.dismiss) var dismiss

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: [handoff.file], applicationActivities: nil)
        controller.completionWithItemsHandler = { _, _, _, _ in dismiss() }
        return controller
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

enum WakeBroadcaster {
    static func send(_ mac: String) throws {
        let packet = try WakeOnLAN.packet(mac)
        let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { throw AppError.wake }
        defer { Darwin.close(fd) }
        var enabled: Int32 = 1
        guard setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &enabled, socklen_t(MemoryLayout<Int32>.size)) == 0
        else { throw AppError.wake }
        var destination = sockaddr_in()
        destination.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        destination.sin_family = sa_family_t(AF_INET)
        destination.sin_port = UInt16(9).bigEndian
        destination.sin_addr = in_addr(s_addr: INADDR_BROADCAST)
        let size = socklen_t(destination.sin_len)
        let sent = withUnsafePointer(to: &destination) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { address in
                packet.withUnsafeBytes { sendto(fd, $0.baseAddress, $0.count, 0, address, size) }
            }
        }
        guard sent == packet.count else { throw AppError.wake }
    }
}
