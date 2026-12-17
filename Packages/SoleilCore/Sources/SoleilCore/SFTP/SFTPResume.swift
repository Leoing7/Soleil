import Darwin
import Foundation

/// What one transfer already copied, kept between its attempts so an interrupted
/// transfer continues where it stopped. Lives in memory only, for one app run.
///
/// Only bytes known to be on the target in one unbroken run from the start of a file
/// count (pipelined requests finish out of order). Before continuing, the last
/// `verifyWindow` bytes are compared with the source; if the source's size or
/// modification time changed since the first attempt, everything starts again.
public final class TransferResume: @unchecked Sendable {
    /// Bytes compared before continuing a file.
    public static let verifyWindow = 64 * 1024

    /// The part file or folder keeps this name across attempts: `.<name>.<token>.soleil-part`.
    public let token: String
    private let lock = NSLock()
    private var recorded: [TransferPlan.Item]?
    private var confirmed: [String: UInt64] = [:]
    private var lastResumed: UInt64 = 0
    private var lastRestarted = false

    public init(token: String = SFTPClient.partToken()) {
        self.token = token
    }

    /// Whether a later attempt could continue (some bytes are confirmed).
    public var hasProgress: Bool { lock.withLock { confirmed.values.contains { $0 > 0 } } }

    /// Bytes the last attempt did not copy again.
    public var resumedBytes: UInt64 { lock.withLock { lastResumed } }

    /// The last attempt found the source changed or a part that did not match and started over.
    public var restartedFromZero: Bool { lock.withLock { lastRestarted } }

    public static func partName(_ name: String, token: String) -> String {
        ".\(name).\(token).soleil-part"
    }

    /// Whether an error leaves the part worth keeping: the connection ended, nothing was refused.
    public static func canContinue(after error: any Error) -> Bool {
        (error as? SFTPError) == .connectionClosed
    }

    /// Starts an attempt; false means nothing can be reused and any old part must go.
    func begin(_ plan: TransferPlan) -> Bool {
        lock.withLock {
            lastResumed = 0
            if let recorded, recorded == plan.items {
                lastRestarted = false
                return true
            }
            lastRestarted = recorded != nil && confirmed.values.contains { $0 > 0 }
            recorded = plan.items
            confirmed = [:]
            return false
        }
    }

    func confirmedBytes(_ key: String) -> UInt64 { lock.withLock { confirmed[key] ?? 0 } }

    func confirm(_ key: String, _ bytes: UInt64) { lock.withLock { confirmed[key] = bytes } }

    func resumed(_ bytes: UInt64) { lock.withLock { lastResumed += bytes } }

    func mismatched() { lock.withLock { lastRestarted = true } }

    /// After a cancel or a refused request, or when the caller removed the part itself:
    /// the next attempt starts from zero.
    public func reset() {
        lock.withLock {
            recorded = nil
            confirmed = [:]
        }
    }
}

/// The end of the unbroken run of finished pieces from `start`.
struct ContiguousProgress {
    private(set) var end: UInt64
    private var pieces: [UInt64: UInt64] = [:]

    init(from start: UInt64) { end = start }

    mutating func add(offset: UInt64, count: Int) {
        let pieceEnd = offset + UInt64(count)
        if offset == end {
            end = pieceEnd
            while let next = pieces.removeValue(forKey: end) { end = next }
        } else if offset > end {
            pieces[offset] = max(pieces[offset] ?? 0, pieceEnd)
        }
    }
}

extension SFTPClient {
    /// 8 random hex digits for a part name.
    public static func partToken() -> String {
        String(UUID().uuidString.prefix(8).lowercased())
    }

    /// Exactly `length` bytes at `offset`, or fewer at end of file.
    func readFully(_ handle: Data, offset: UInt64, length: Int) async throws -> Data {
        var result = Data()
        while result.count < length {
            guard let data = try await read(handle, offset: offset + UInt64(result.count),
                                            length: min(length - result.count, limits.readLength)),
                  !data.isEmpty else { break }
            result.append(data)
        }
        return result
    }

    /// Where a download of one file can continue: the confirmed bytes, if the local part
    /// still has them and its last `verifyWindow` bytes match the remote file.
    func downloadContinuePoint(_ handle: Data, local: URL, size: UInt64, key: String,
                               resume: TransferResume?, reuse: Bool) async throws -> UInt64 {
        guard reuse, let resume else { return 0 }
        let attributes = try? FileManager.default.attributesOfItem(atPath: local.path)
        guard let localSize = (attributes?[.size] as? NSNumber)?.uint64Value, localSize > 0 else { return 0 }
        let point = min(resume.confirmedBytes(key), localSize, size)
        guard point > 0 else { return 0 }
        let window = Int(min(UInt64(TransferResume.verifyWindow), point))
        let remote = try await readFully(handle, offset: point - UInt64(window), length: window)
        guard let ours = Self.localBytes(local, offset: point - UInt64(window), length: window),
              remote == ours else {
            resume.mismatched()
            return 0
        }
        return point
    }

    /// Where an upload of one file can continue: the confirmed bytes, if the remote part
    /// still has them and its last `verifyWindow` bytes match the local file.
    func uploadContinuePoint(_ remotePath: String, local: URL, size: UInt64, key: String,
                             resume: TransferResume?, reuse: Bool) async throws -> UInt64 {
        guard reuse, let resume else { return 0 }
        guard let attributes = try? await stat(remotePath), let remoteSize = attributes.size,
              remoteSize > 0, remoteSize <= size else { return 0 }
        let point = min(resume.confirmedBytes(key), remoteSize)
        guard point > 0 else { return 0 }
        let window = Int(min(UInt64(TransferResume.verifyWindow), point))
        let handle = try await open(remotePath, flags: .read)
        let remote: Data
        do {
            remote = try await readFully(handle, offset: point - UInt64(window), length: window)
        } catch {
            try? await closeHandle(handle)
            throw error
        }
        try? await closeHandle(handle)
        guard let ours = Self.localBytes(local, offset: point - UInt64(window), length: window),
              remote == ours else {
            resume.mismatched()
            return 0
        }
        return point
    }

    static func localBytes(_ url: URL, offset: UInt64, length: Int) -> Data? {
        guard let file = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? file.close() }
        guard (try? file.seek(toOffset: offset)) != nil else { return nil }
        return try? file.read(upToCount: length)
    }
}
