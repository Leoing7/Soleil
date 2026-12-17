import AppKit
import Darwin
import Foundation
import SoleilCore
import Security

/// Copies and parses incoming documents before the sender can remove temporary files.
struct OpenedRDPDocument {
    let result: Result<RDPFileConnection, Error>

    static func read(_ urls: [URL]) -> [Self] {
        urls.filter { $0.isFileURL && $0.pathExtension.lowercased() == "rdp" }.map { url in
            Self(result: Result {
                let fd = Darwin.open(url.path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
                guard fd >= 0 else { throw DocumentError.invalidFile }
                let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
                defer { try? handle.close() }
                var info = stat()
                guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG else {
                    throw DocumentError.invalidFile
                }
                let sizeLimit = 1_048_576
                let data = try handle.read(upToCount: sizeLimit + 1) ?? Data()
                guard data.count <= sizeLimit else { throw DocumentError.tooLarge }
                return try RDPFileConnection(file: RDPFile.parse(data))
            })
        }
    }

    enum DocumentError: LocalizedError {
        case invalidFile, tooLarge

        var errorDescription: String? {
            switch self {
            case .invalidFile: "无法读取这个 RDP 文件。"
            case .tooLarge: "RDP 文件超过 1 MB。"
            }
        }
    }

    /// The audit token is filled in by Apple Events. A missing token or failed check
    /// takes the same confirmation path as any other application.
    @MainActor static func isFromFinder(_ event: NSAppleEventDescriptor?) -> Bool {
        let senderAuditToken: AEKeyword = 0x746f_6b6e // 'tokn'
        guard let token = event?.attributeDescriptor(forKeyword: senderAuditToken)?.data,
              token.count == MemoryLayout<audit_token_t>.size else { return false }
        let flags = SecCSFlags(rawValue: 0)
        var guest: SecCode?
        let attributes = [kSecGuestAttributeAudit as String: token] as CFDictionary
        guard SecCodeCopyGuestWithAttributes(nil, attributes, flags, &guest) == errSecSuccess, let guest else {
            return false
        }
        var requirement: SecRequirement?
        let finder = #"identifier "com.apple.finder" and anchor apple"#
        guard SecRequirementCreateWithString(finder as CFString, flags, &requirement) == errSecSuccess else {
            return false
        }
        return SecCodeCheckValidity(guest, flags, requirement) == errSecSuccess
    }
}
