import Foundation

public struct RemoteTunnel: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let status: String
    public let want: Bool
    public let type: String?
    public let group: String?
}

public struct RemoteCoreSnapshot: Codable, Equatable, Sendable {
    public let version: String
    public let tunnels: [RemoteTunnel]
}

public struct RemoteCoreClient: Sendable {
    public enum Operation: Sendable {
        case status
        case start(String)
        case stop(String)
    }

    private let transport: SSHTransport

    public init(transport: SSHTransport) { self.transport = transport }

    public func request(_ operation: Operation, hostID: String) async throws -> RemoteCoreSnapshot {
        let connection = try await transport.connect(to: hostID)
        defer { connection.close() }
        let stream = try await connection.open([.exec("sh \"$HOME/.ssh-deck/run.sh\" bridge")])
        defer { stream.close() }
        let timer = stream.channel.eventLoop.scheduleTask(in: .seconds(20)) { stream.close() }
        defer { timer.cancel() }
        var peer = RemotePeer(stream)
        let banner = try await peer.message()
        guard banner["event"].string == "bridge", let token = banner["data"]["token"].string,
              !token.isEmpty, token.utf8.count <= 512 else { throw RemoteCoreFailure.bridge }
        let hello = try await peer.call("hello", params: ["token": .string(token), "client": .string("ios")])
        switch operation {
        case .status: break
        case .start(let id): try await control("tunnel.start", id: id, peer: &peer)
        case .stop(let id): try await control("tunnel.stop", id: id, peer: &peer)
        }
        let config = try await peer.call("cfg.get")
        let state = try await peer.call("state.get")
        guard let tunnels = state["tunnels"].array, tunnels.count <= 2000 else { throw RemoteCoreFailure.protocolError }
        var definitions: [String: RPCValue] = [:]
        for definition in config["tunnels"].array ?? [] {
            if let id = definition["id"].string { definitions[id] = definition }
        }
        let items = tunnels.compactMap { raw -> RemoteTunnel? in
            guard let id = raw["id"].string, PairPayload.validID(id),
                  let status = raw["status"].string else { return nil }
            let definition = definitions[id] ?? .null
            let desired = raw["appliedRoute"] != .null || ["running", "connecting", "retrying"].contains(status)
            return RemoteTunnel(id: id, name: String((definition["name"].string ?? id).prefix(200)),
                                status: String(status.prefix(40)), want: desired,
                                type: definition["type"].string, group: definition["group"].string)
        }
        return RemoteCoreSnapshot(version: String((hello["version"].string ?? "").prefix(40)), tunnels: items)
    }

    private func control(_ method: String, id: String, peer: inout RemotePeer) async throws {
        guard PairPayload.validID(id) else { throw RemoteCoreFailure.protocolError }
        _ = try await peer.call(method, params: ["id": .string(id)])
    }
}

public enum RemoteCoreFailure: LocalizedError, Sendable {
    case bridge, authorization, operation, protocolError

    public var errorDescription: String? {
        switch self {
        case .bridge: "远端后台桥未就绪，请确认该主机已部署 SSH Deck 后台"
        case .authorization: "远端后台身份验证失败"
        case .operation: "远端后台拒绝了该操作"
        case .protocolError: "远端后台返回了无效数据"
        }
    }
}

private struct RemotePeer {
    private let stream: SSHStream
    private var reader: AsyncThrowingStream<SSHOutput, any Error>.AsyncIterator
    private var buffer = Data()
    private var sequence = 0

    init(_ stream: SSHStream) {
        self.stream = stream
        self.reader = stream.output.makeAsyncIterator()
    }

    mutating func call(_ method: String, params: [String: RPCValue] = [:]) async throws -> RPCValue {
        sequence += 1
        let envelope: RPCValue = .object(["id": .int(sequence), "method": .string(method), "params": .object(params)])
        var line = try JSONEncoder().encode(envelope)
        defer { line.resetBytes(in: line.startIndex..<line.endIndex) }
        line.append(10)
        try await stream.write(line)
        for _ in 0..<512 {
            let reply = try await message()
            if reply["id"].int == sequence, reply["method"] == .null {
                guard reply["error"] == .null else {
                    throw method == "hello" ? RemoteCoreFailure.authorization : RemoteCoreFailure.operation
                }
                return reply["result"]
            }
        }
        throw RemoteCoreFailure.protocolError
    }

    mutating func message() async throws -> RPCValue {
        while true {
            if let index = buffer.firstIndex(of: 10) {
                let line = Data(buffer[..<index])
                buffer.removeSubrange(...index)
                if line.isEmpty { continue }
                guard line.count <= 1 * 1024 * 1024,
                      let message = try? JSONDecoder().decode(RPCValue.self, from: line)
                else { throw RemoteCoreFailure.protocolError }
                return message
            }
            guard buffer.count <= 1 * 1024 * 1024 else { throw RemoteCoreFailure.protocolError }
            guard let event = try await reader.next() else { throw RemoteCoreFailure.bridge }
            if case .bytes(let bytes) = event { buffer.append(bytes) }
        }
    }
}
