import CryptoKit
import Darwin
import Foundation

enum DockProxyBinary {
    struct Inspected {
        let digest: SHA256.Digest
        let rpathPatch: (offset: Int, bytes: Data)?

        func relocate(_ clonedExecutable: URL) throws {
            guard let rpathPatch else { return }
            let handle = try FileHandle(forWritingTo: clonedExecutable)
            defer { try? handle.close() }
            try handle.seek(toOffset: UInt64(rpathPatch.offset))
            try handle.write(contentsOf: rpathPatch.bytes)
        }
    }

    static func digest(of url: URL) -> SHA256.Digest? {
        inspect(url)?.digest
    }

    /// Re-signing a copied arm64 Mach-O changes only the code signature and the
    /// load commands that describe its size. Hash every remaining byte.
    static func inspect(_ url: URL, forSession: Bool = false) -> Inspected? {
        guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              values.isRegularFile == true, let size = values.fileSize, (32...8_388_608).contains(size),
              var data = try? Data(contentsOf: url), data.count == size else { return nil }
        func uint32(_ at: Int) -> UInt32 {
            data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: at, as: UInt32.self).littleEndian }
        }
        guard uint32(0) == 0xfeedfacf, uint32(4) == 0x0100000c else { return nil }
        let commandLimit = 32 + Int(uint32(20))
        guard commandLimit <= size else { return nil }
        var command = 32
        var coveredSize: Int?
        var linkedit: Int?
        var rpathPatch: (offset: Int, bytes: Data)?
        while command + 8 <= commandLimit {
            let kind = uint32(command)
            let length = Int(uint32(command + 4))
            guard length >= 8, length <= commandLimit - command else { return nil }
            // stage_engine.sh links the nested helper against the *outer* Frameworks.
            // The self-contained clone needs a shorter LC_RPATH. Keep command sizes
            // intact, and hash exactly the bytes expected after relocation and signing.
            if forSession, kind == 0x8000001c {
                guard length >= 12 else { return nil }
                let offset = Int(uint32(command + 8))
                guard offset >= 12, offset < length else { return nil }
                let range = command + offset ..< command + length
                let path = data[range].prefix(while: { $0 != 0 })
                let local = "@executable_path/../Frameworks"
                if path.elementsEqual("@executable_path/../../../../Frameworks".utf8) {
                    guard rpathPatch == nil else { return nil }
                    var patch = Data(local.utf8)
                    patch.append(Data(count: range.count - patch.count))
                    data.replaceSubrange(range, with: patch)
                    rpathPatch = (range.lowerBound, patch)
                } else if !path.elementsEqual(local.utf8) { return nil }
            }
            if kind == 0x1d, length == 16 {
                let start = Int(uint32(command + 8))
                let count = Int(uint32(command + 12))
                guard coveredSize == nil, start >= commandLimit, start <= size, count == size - start,
                      count > 0 else { return nil }
                coveredSize = start
                data.resetBytes(in: command + 8 ..< command + 16)
            }
            if kind == 0x19, length >= 72,
               data[command + 8 ..< command + 24].prefix(while: { $0 != 0 }).elementsEqual("__LINKEDIT".utf8) {
                guard linkedit == nil else { return nil }
                linkedit = command
            }
            command += length
        }
        guard command == commandLimit, let coveredSize, let linkedit else { return nil }
        data.resetBytes(in: linkedit + 32 ..< linkedit + 40) // __LINKEDIT vmsize
        data.resetBytes(in: linkedit + 48 ..< linkedit + 56) // __LINKEDIT filesize
        return Inspected(digest: SHA256.hash(data: data.prefix(coveredSize)), rpathPatch: rpathPatch)
    }

    static func executablePath(for pid: pid_t) -> URL? {
        var buffer = [CChar](repeating: 0, count: 4096)
        let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
        guard length > 0, let file = String(bytes: buffer.prefix(Int(length)).prefix(while: { $0 != 0 })
            .map({ UInt8(bitPattern: $0) }), encoding: .utf8) else { return nil }
        return URL(fileURLWithPath: file).resolvingSymlinksInPath().standardizedFileURL
    }
}
