import Foundation
import NIOCore
import NIOPosix
import NIOSSH

public struct TerminalSize: Codable, Sendable {
    public let columns: Int
    public let rows: Int

    public init(columns: Int = 80, rows: Int = 24) {
        self.columns = min(500, max(2, columns))
        self.rows = min(300, max(2, rows))
    }
}

public enum SSHOutput: Sendable {
    case bytes(Data)
    case stderr(Data)
    case exit(Int)
}

public struct SSHStream: Sendable {
    public let output: AsyncThrowingStream<SSHOutput, any Error>
    let channel: any Channel

    public var isActive: Bool { channel.isActive }

    public func write(_ bytes: Data) async throws {
        guard bytes.count <= 64 * 1024 else { throw SSHFailure.outputTooLarge }
        var buffer = channel.allocator.buffer(capacity: bytes.count)
        buffer.writeBytes(bytes)
        try await channel.writeAndFlush(SSHChannelData(type: .channel, data: .byteBuffer(buffer))).get()
    }

    public func resize(_ size: TerminalSize) async throws {
        let event = SSHChannelRequestEvent.WindowChangeRequest(
            terminalCharacterWidth: size.columns, terminalRowHeight: size.rows,
            terminalPixelWidth: 0, terminalPixelHeight: 0
        )
        try await channel.triggerUserOutboundEvent(event).get()
    }

    public func close() { channel.close(promise: nil) }
}

public struct CommandResult: Sendable, Codable {
    public let stdout: Data
    public let stderr: Data
    public let status: Int

    public func checkedText() throws -> String {
        guard status == 0 else { throw SSHFailure.commandFailed(status) }
        return String(decoding: stdout, as: UTF8.self)
    }
}

public final class SSHConnection: Sendable {
    let route: [any Channel]
    let group: MultiThreadedEventLoopGroup
    public let host: HostProfile
    var channel: any Channel { route[route.count - 1] }
    public var isActive: Bool { channel.isActive }

    init(route: [any Channel], host: HostProfile, group: MultiThreadedEventLoopGroup) {
        self.route = route
        self.host = host
        self.group = group
    }

    public func close() {
        for hop in route.reversed() { hop.close(promise: nil) }
    }

    public func terminal(size: TerminalSize = .init()) async throws -> SSHStream {
        var requests: [SessionRequest] = [.pty(size)]
        if host.tmux == true {
            let name = host.tmuxName.flatMap { $0.isEmpty ? nil : $0 } ?? "ssh-deck"
            guard name.wholeMatch(of: /[A-Za-z0-9_-]{1,40}/) != nil else { throw SSHFailure.hostInvalid }
            requests.append(.exec("exec tmux new-session -A -s '\(name)'"))
        } else { requests.append(.shell) }
        return try await open(requests)
    }

    public func execute(_ command: String, limit: Int = 512 * 1024) async throws -> CommandResult {
        guard command.utf8.count <= 64 * 1024, !command.contains("\0") else { throw SSHFailure.invalidData }
        let stream = try await open([.exec(command)])
        defer { stream.close() }
        let timer = stream.channel.eventLoop.scheduleTask(in: .seconds(15)) { stream.close() }
        defer { timer.cancel() }
        var stdout = Data()
        var stderr = Data()
        var status: Int?
        for try await message in stream.output {
            switch message {
            case .bytes(let bytes): stdout.append(bytes)
            case .stderr(let bytes): stderr.append(bytes)
            case .exit(let code): status = code
            }
            if stdout.count + stderr.count > limit { throw SSHFailure.outputTooLarge }
        }
        try Task.checkCancellation()
        guard let status else { throw SSHFailure.closed }
        return CommandResult(stdout: stdout, stderr: stderr, status: status)
    }

    func open(_ requests: [SessionRequest]) async throws -> SSHStream {
        let (output, continuation) = AsyncThrowingStream<SSHOutput, any Error>.makeStream(bufferingPolicy: .bufferingOldest(128))
        let ready = channel.eventLoop.makePromise(of: Void.self)
        let child = try await Self.makeChannel(on: channel, type: .session) { new in
            try new.pipeline.syncOperations.addHandler(SessionHandler(requests, ready: ready, output: continuation))
        }.get()
        let timer = child.eventLoop.scheduleTask(in: .seconds(12)) { child.close(promise: nil) }
        defer { timer.cancel() }
        do {
            try await withTaskCancellationHandler {
                try await ready.futureResult.get()
            } onCancel: { child.close(promise: nil) }
            try Task.checkCancellation()
        } catch {
            child.close(promise: nil)
            throw error
        }
        continuation.onTermination = { _ in child.close(promise: nil) }
        return SSHStream(output: output, channel: child)
    }

    static func makeChannel(on parent: any Channel, type: SSHChannelType,
                            setup: @escaping @Sendable (any Channel) throws -> Void) -> EventLoopFuture<any Channel> {
        let promise = parent.eventLoop.makePromise(of: (any Channel).self)
        parent.eventLoop.execute {
            do {
                let ssh = try parent.pipeline.syncOperations.handler(type: NIOSSHHandler.self)
                ssh.createChannel(promise, channelType: type) { child, _ in
                    child.eventLoop.makeCompletedFuture { try setup(child) }
                }
            } catch { promise.fail(error) }
        }
        return promise.futureResult
    }
}

enum SessionRequest: Sendable {
    case pty(TerminalSize), shell, exec(String), subsystem(String)

    func send(on context: ChannelHandlerContext) {
        switch self {
        case .pty(let size):
            context.triggerUserOutboundEvent(SSHChannelRequestEvent.PseudoTerminalRequest(
                wantReply: true, term: "xterm-256color", terminalCharacterWidth: size.columns,
                terminalRowHeight: size.rows, terminalPixelWidth: 0, terminalPixelHeight: 0,
                terminalModes: .init([:])
            ), promise: nil)
        case .shell:
            context.triggerUserOutboundEvent(SSHChannelRequestEvent.ShellRequest(wantReply: true), promise: nil)
        case .exec(let command):
            context.triggerUserOutboundEvent(SSHChannelRequestEvent.ExecRequest(command: command, wantReply: true), promise: nil)
        case .subsystem(let subsystem):
            context.triggerUserOutboundEvent(SSHChannelRequestEvent.SubsystemRequest(subsystem: subsystem, wantReply: true), promise: nil)
        }
    }
}

private final class SessionHandler: ChannelInboundHandler {
    typealias InboundIn = SSHChannelData

    private var pending: ArraySlice<SessionRequest>
    private var ready: EventLoopPromise<Void>?
    private let output: AsyncThrowingStream<SSHOutput, any Error>.Continuation

    init(_ requests: [SessionRequest], ready: EventLoopPromise<Void>,
         output: AsyncThrowingStream<SSHOutput, any Error>.Continuation) {
        self.pending = requests[...]
        self.ready = ready
        self.output = output
    }

    func channelActive(context: ChannelHandlerContext) {
        next(on: context)
        context.fireChannelActive()
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let message = unwrapInboundIn(data)
        guard case .byteBuffer(let bytes) = message.data else {
            errorCaught(context: context, error: SSHFailure.invalidData)
            return
        }
        let body = Data(bytes.readableBytesView)
        let event: SSHOutput = message.type == .stdErr ? .stderr(body) : .bytes(body)
        if case .dropped = output.yield(event) {
            errorCaught(context: context, error: SSHFailure.outputTooLarge)
        }
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if event is ChannelSuccessEvent {
            if ready != nil { next(on: context) }
        } else if event is ChannelFailureEvent {
            errorCaught(context: context, error: SSHFailure.channelRefused)
        } else if let exit = event as? SSHChannelRequestEvent.ExitStatus {
            _ = output.yield(.exit(exit.exitStatus))
        } else if event is SSHChannelRequestEvent.ExitSignal {
            _ = output.yield(.exit(128))
        } else {
            context.fireUserInboundEventTriggered(event)
        }
    }

    func channelInactive(context: ChannelHandlerContext) {
        finishReady(.failure(SSHFailure.closed))
        output.finish()
        context.fireChannelInactive()
    }

    func errorCaught(context: ChannelHandlerContext, error: any Error) {
        finishReady(.failure(error))
        output.finish(throwing: error)
        context.close(promise: nil)
    }

    private func next(on context: ChannelHandlerContext) {
        if let step = pending.popFirst() { step.send(on: context) }
        else { finishReady(.success(())) }
    }

    private func finishReady(_ result: Result<Void, any Error>) {
        let promise = ready
        ready = nil
        promise?.completeWith(result)
    }
}

final class SSHByteAdapter: ChannelDuplexHandler {
    typealias InboundIn = SSHChannelData
    typealias InboundOut = ByteBuffer
    typealias OutboundIn = ByteBuffer
    typealias OutboundOut = SSHChannelData

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let message = unwrapInboundIn(data)
        guard message.type == .channel, case .byteBuffer(let bytes) = message.data else {
            context.close(promise: nil)
            return
        }
        context.fireChannelRead(wrapInboundOut(bytes))
    }

    func write(context: ChannelHandlerContext, data: NIOAny, promise: EventLoopPromise<Void>?) {
        context.write(wrapOutboundOut(SSHChannelData(type: .channel, data: .byteBuffer(unwrapOutboundIn(data)))), promise: promise)
    }
}
