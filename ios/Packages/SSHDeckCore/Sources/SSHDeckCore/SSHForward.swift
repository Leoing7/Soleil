import NIOCore
import NIOPosix
import NIOSSH

public struct ForegroundForward: Sendable {
    public let port: Int
    let traffic: ForwardTraffic
    public var live: TrafficSnapshot { isActive ? traffic.snapshot() : TrafficSnapshot() }
    let listener: any Channel
    let connection: SSHConnection

    public var isActive: Bool { listener.isActive && connection.isActive }

    public func close() {
        traffic.stop()
        listener.close(promise: nil)
        connection.close()
    }
}

public extension SSHConnection {
    func forward(localPort: Int, to host: String, port: Int) async throws -> ForegroundForward {
        guard (0...65535).contains(localPort), (1...65535).contains(port), !host.isEmpty,
              host.utf8.count <= 253, !host.contains("\0") else { throw SSHFailure.hostInvalid }
        let parent = channel
        let traffic = ForwardTraffic()
        let listener = try await ServerBootstrap(group: parent.eventLoop)
            .serverChannelOption(ChannelOptions.backlog, value: 16)
            .serverChannelOption(ChannelOptions.socketOption(.so_reuseaddr), value: 1)
            .childChannelOption(ChannelOptions.autoRead, value: false)
            .childChannelInitializer { incoming in
                guard let origin = incoming.remoteAddress else {
                    return incoming.eventLoop.makeFailedFuture(SSHFailure.connectionFailed)
                }
                let id = traffic.open(from: "\(origin.ipAddress ?? "127.0.0.1"):\(origin.port ?? 0)", to: "\(host):\(port)")
                incoming.closeFuture.whenComplete { _ in traffic.end(id) }
                let type = SSHChannelType.directTCPIP(.init(targetHost: host, targetPort: port, originatorAddress: origin))
                return Self.makeChannel(on: parent, type: type) { remote in
                    try remote.pipeline.syncOperations.addHandler(SSHByteAdapter())
                    try remote.pipeline.syncOperations.addHandler(ForwardPipe(peer: incoming, traffic: traffic, id: id, down: true))
                }.flatMap { remote in
                    incoming.eventLoop.makeCompletedFuture {
                        try incoming.pipeline.syncOperations.addHandler(ForwardPipe(peer: remote, traffic: traffic, id: id, down: false))
                    }
                }
            }.bind(host: "127.0.0.1", port: localPort).get()
        guard let port = listener.localAddress?.port else {
            listener.close(promise: nil)
            throw SSHFailure.connectionFailed
        }
        channel.closeFuture.whenComplete { _ in
            traffic.stop()
            listener.close(promise: nil)
        }
        return ForegroundForward(port: port, traffic: traffic, listener: listener, connection: self)
    }
}

private final class ForwardPipe: ChannelInboundHandler {
    typealias InboundIn = ByteBuffer
    private let peer: any Channel

    private let traffic: ForwardTraffic
    private let id: String
    private let down: Bool

    init(peer: any Channel, traffic: ForwardTraffic, id: String, down: Bool) {
        self.peer = peer
        self.traffic = traffic
        self.id = id
        self.down = down
    }

    func channelActive(context: ChannelHandlerContext) {
        context.fireChannelActive()
        context.read()
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let source = context.channel
        let buffer = unwrapInboundIn(data)
        traffic.record(id, down: down ? buffer.readableBytes : 0, up: down ? 0 : buffer.readableBytes)
        peer.writeAndFlush(buffer).whenComplete { result in
            switch result {
            case .success: source.read()
            case .failure: source.close(promise: nil)
            }
        }
    }

    func channelInactive(context: ChannelHandlerContext) {
        peer.close(promise: nil)
        context.fireChannelInactive()
    }

    func errorCaught(context: ChannelHandlerContext, error: any Error) {
        context.close(promise: nil)
    }
}
