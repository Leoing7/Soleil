import NIOCore
import NIOPosix
import NIOSSH

public actor SSHTransport {
    private let group = MultiThreadedEventLoopGroup(numberOfThreads: 1)
    public let configuration: DeckConfiguration
    private let trust: HostTrustDecision

    public init(configuration: DeckConfiguration, trust: @escaping HostTrustDecision) {
        self.configuration = configuration
        self.trust = trust
    }

    public func shutdown() async throws { try await group.shutdownGracefully() }

    public func connect(to hostID: String, via explicit: [String] = []) async throws -> SSHConnection {
        let config = await configuration.snapshot()
        let target = try config.host(hostID)
        let route = try Self.route(to: target, via: explicit, config: config)
        var opened: [any Channel] = []
        do {
            for host in route {
                try Task.checkCancellation()
                let current = try await connectHop(host, over: opened.last)
                opened.append(current)
            }
            return SSHConnection(route: opened, host: target, group: group)
        } catch {
            for hop in opened.reversed() { hop.close(promise: nil) }
            if error is SSHFailure || error is ConfigError || error is CancellationError { throw error }
            throw SSHFailure.connectionFailed
        }
    }

    private static func route(to target: HostProfile, via explicit: [String], config: ConfigSnapshot) throws -> [HostProfile] {
        guard explicit.count <= 5 else { throw SSHFailure.routeInvalid }
        var used: Set<String> = []
        var route: [HostProfile] = []
        var stack: Set<String> = []
        func visit(_ host: HostProfile) throws {
            guard stack.insert(host.id).inserted, stack.count + route.count <= 12 else { throw SSHFailure.routeInvalid }
            defer { stack.remove(host.id) }
            if used.contains(host.id) { return }
            if let jump = host.jumpHostId, !jump.isEmpty { try visit(config.host(jump)) }
            route.append(host)
            used.insert(host.id)
        }
        for hop in explicit {
            guard hop != target.id, !used.contains(hop) else { throw SSHFailure.routeInvalid }
            try visit(config.host(hop))
        }
        guard !used.contains(target.id) else { throw SSHFailure.routeInvalid }
        try visit(target)
        return route
    }

    private func connectHop(_ host: HostProfile, over parent: (any Channel)?) async throws -> any Channel {
        let auth = try await ClientAuthentication(configuration: configuration, host: host)
        let verify = ServerAuthentication(configuration: configuration, host: host, decide: trust)
        let loop = parent?.eventLoop ?? group.next()
        let ready = loop.makePromise(of: Void.self)
        let install: @Sendable (any Channel) throws -> Void = { channel in
            let handler = NIOSSHHandler(
                role: .client(.init(userAuthDelegate: auth, serverAuthDelegate: verify)),
                allocator: channel.allocator, inboundChildChannelInitializer: nil
            )
            let pipeline = channel.pipeline.syncOperations
            if parent != nil { try pipeline.addHandler(SSHByteAdapter()) }
            try pipeline.addHandler(handler)
            try pipeline.addHandler(SSHHandshake(ready: ready))
        }
        let port = host.port ?? 22
        let channel: any Channel
        if let parent {
            let origin = try SocketAddress(ipAddress: "127.0.0.1", port: 0)
            let forwarding = SSHChannelType.DirectTCPIP(targetHost: host.host, targetPort: port, originatorAddress: origin)
            channel = try await SSHConnection.makeChannel(on: parent, type: .directTCPIP(forwarding), setup: install).get()
        } else {
            channel = try await ClientBootstrap(group: loop)
                .connectTimeout(.seconds(8))
                .channelInitializer { channel in channel.eventLoop.makeCompletedFuture { try install(channel) } }
                .connect(host: host.host, port: port).get()
        }
        let timeout = loop.scheduleTask(in: .seconds(50)) { channel.close(promise: nil) }
        defer { timeout.cancel() }
        do {
            try await withTaskCancellationHandler {
                try await ready.futureResult.get()
            } onCancel: { channel.close(promise: nil) }
            try Task.checkCancellation()
            return channel
        } catch {
            channel.close(promise: nil)
            throw error
        }
    }
}
