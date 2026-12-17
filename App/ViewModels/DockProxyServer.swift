import Darwin
import Foundation
import OSLog

/// Reads are bounded and dispatched away from the listener. A slow or untrusted
/// peer must not hold up status checks from other Dock proxies.
final class DockProxyServer: @unchecked Sendable {
    private let source: DispatchSourceRead
    private let serial = DispatchQueue(label: "io.github.leoing7.soleil.dock")
    private let workers = DispatchQueue(label: "io.github.leoing7.soleil.dock.requests", attributes: .concurrent)
    private let capacity = DispatchSemaphore(value: 24)
    private let handle: @MainActor @Sendable (DockIPC.Request, DockProxyBundles.Peer) -> DockIPC.Reply
    private let handleLegacy: @MainActor @Sendable (DockIPC.Request, pid_t) -> Bool
    private var timeSlice: UInt64 = 0
    private var requestsInSlice = 0

    init?(handle: @escaping @MainActor @Sendable (DockIPC.Request, DockProxyBundles.Peer) -> DockIPC.Reply,
          handleLegacy: @escaping @MainActor @Sendable (DockIPC.Request, pid_t) -> Bool) {
        guard let listener = DockIPC.listen() else { return nil }
        self.handle = handle
        self.handleLegacy = handleLegacy
        source = DispatchSource.makeReadSource(fileDescriptor: listener.socket, queue: serial)
        source.setEventHandler { [weak self] in self?.accept(on: listener.socket) }
        source.setCancelHandler { DockIPC.stopListening(socket: listener.socket, lock: listener.lock) }
        source.resume()
    }

    deinit { source.cancel() }

    private func accept(on listener: Int32) {
        let fd = Darwin.accept(listener, nil, nil)
        guard fd >= 0 else { return }
        let slice = DockIPC.now / 1_000_000_000
        if timeSlice != slice { timeSlice = slice; requestsInSlice = 0 }
        requestsInSlice += 1
        guard requestsInSlice <= 96, let pid = DockIPC.peerPID(fd), capacity.wait(timeout: .now()) == .success
        else { close(fd); return }
        workers.async { [self] in
            DockIPC.configure(fd)
            guard let request = DockIPC.read(DockIPC.Request.self, from: fd) else {
                close(fd)
                capacity.signal()
                return
            }
            let peer = DockProxyBundles.peer(pid, for: request.proxy)
            Task { @MainActor [self] in
                let reply: DockIPC.Reply
                if let peer {
                    reply = handle(request, peer)
                } else {
                    let reason: DockIPC.ExitReason = handleLegacy(request, pid) ? .versionTooOld : .authenticationFailed
                    Logger(subsystem: "io.github.leoing7.soleil", category: "RemoteApp")
                        .debug("Dock proxy PID \(pid) rejected: \(reason.rawValue, privacy: .public)")
                    reply = DockIPC.Reply(windows: [], reason: reason)
                }
                workers.async { [self] in
                    DockIPC.write(reply, to: fd)
                    close(fd)
                    capacity.signal()
                }
            }
        }
    }
}
