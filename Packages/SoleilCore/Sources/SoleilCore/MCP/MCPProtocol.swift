import Foundation

/// A tool the Soleil MCP server offers.
public struct MCPTool: Equatable, Sendable {
    public let name: String
    public let title: String
    public let description: String
    public let inputSchema: MCPJSON
    public let readOnly: Bool

    public init(name: String, title: String, description: String, inputSchema: MCPJSON, readOnly: Bool) {
        self.name = name
        self.title = title
        self.description = description
        self.inputSchema = inputSchema
        self.readOnly = readOnly
    }

    var json: MCPJSON {
        [
            "name": .string(name),
            "title": .string(title),
            "description": .string(description),
            "inputSchema": inputSchema,
            "annotations": [
                "title": .string(title),
                "readOnlyHint": .bool(readOnly),
                "destructiveHint": false,
                "openWorldHint": false,
            ],
        ]
    }
}

public enum MCPContent: Equatable, Sendable {
    case text(String)
    case image(Data, mimeType: String)

    var json: MCPJSON {
        switch self {
        case let .text(text):
            return ["type": "text", "text": .string(text)]
        case let .image(data, mimeType):
            return ["type": "image", "data": .string(data.base64EncodedString()), "mimeType": .string(mimeType)]
        }
    }
}

public struct MCPToolResult: Equatable, Sendable {
    public var content: [MCPContent]
    public var isError: Bool

    public init(content: [MCPContent], isError: Bool = false) {
        self.content = content
        self.isError = isError
    }

    /// A failure the model can read and act on (tool errors are results, not protocol errors).
    public static func failure(_ code: String, _ message: String) -> MCPToolResult {
        let body: MCPJSON = ["error": .string(code), "message": .string(message)]
        return MCPToolResult(content: [.text(body.compactString)], isError: true)
    }

    var json: MCPJSON {
        ["content": .array(content.map(\.json)), "isError": .bool(isError)]
    }
}

/// The connected MCP client as Soleil knows it. The name is what the client says it is: shown
/// to the user, never used to decide access.
public struct MCPClientInfo: Equatable, Sendable {
    public let connection: UInt64
    public let processID: Int32
    public var name: String?
    public var version: String?

    public init(connection: UInt64, processID: Int32, name: String? = nil, version: String? = nil) {
        self.connection = connection
        self.processID = processID
        self.name = name
        self.version = version
    }

    public var displayName: String {
        guard let name, !name.isEmpty else { return "Agent 客户端" }
        return name
    }
}

public protocol MCPToolProvider: Sendable {
    func tools() async -> [MCPTool]
    func call(_ name: String, arguments: [String: MCPJSON], client: MCPClientInfo) async -> MCPToolResult
    func client(_ client: MCPClientInfo, connected: Bool) async
}

/// One MCP connection's JSON-RPC: `initialize`, `ping`, `tools/list` and `tools/call`.
/// Messages are single JSON objects (MCP over stdio has no batches); requests may be answered
/// out of order.
public actor MCPProtocolSession {
    public static let supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
    public static let serverName = "soleil"

    public private(set) var client: MCPClientInfo
    private let provider: any MCPToolProvider
    private let serverVersion: String
    private let instructions: String

    public init(client: MCPClientInfo, provider: any MCPToolProvider, serverVersion: String,
                instructions: String) {
        self.client = client
        self.provider = provider
        self.serverVersion = serverVersion
        self.instructions = instructions
    }

    /// The version to answer `initialize` with: the client's own when we know it, or when it
    /// is newer than ours (the tools here use nothing a later revision removed); else ours.
    public static func negotiatedVersion(_ requested: String?) -> String {
        guard let requested else { return supportedVersions[0] }
        if supportedVersions.contains(requested) { return requested }
        let isDate = requested.count == 10 && requested.allSatisfy { $0.isNumber || $0 == "-" }
        if isDate, requested > supportedVersions[0] { return requested }
        return supportedVersions[0]
    }

    /// The reply line (without its newline) to one message, or nil for a notification.
    public func handle(_ line: Data) async -> Data? {
        guard let message = try? JSONDecoder().decode(MCPJSON.self, from: line),
              case let .object(body) = message else {
            return Self.error(id: .null, code: -32700, message: "Parse error")
        }
        guard body["jsonrpc"]?.stringValue == "2.0", let method = body["method"]?.stringValue else {
            // A response to us (we send no requests) or garbage: answer garbage that has an id.
            if body["method"] == nil, body["result"] != nil || body["error"] != nil { return nil }
            return Self.error(id: body["id"] ?? .null, code: -32600, message: "Invalid Request")
        }
        guard let id = body["id"], id != .null else { return nil } // notification
        let params = body["params"]?.objectValue ?? [:]

        switch method {
        case "initialize":
            let info = params["clientInfo"]
            client.name = info?["name"]?.stringValue.map { String($0.prefix(80)) }
            client.version = info?["version"]?.stringValue.map { String($0.prefix(40)) }
            await provider.client(client, connected: true)
            let result: MCPJSON = [
                "protocolVersion": .string(Self.negotiatedVersion(params["protocolVersion"]?.stringValue)),
                "capabilities": ["tools": ["listChanged": false]],
                "serverInfo": ["name": .string(Self.serverName), "title": "Soleil", "version": .string(serverVersion)],
                "instructions": .string(instructions),
            ]
            return Self.result(id: id, result)
        case "ping":
            return Self.result(id: id, [:])
        case "tools/list":
            let tools = await provider.tools()
            return Self.result(id: id, ["tools": .array(tools.map(\.json))])
        case "tools/call":
            guard let name = params["name"]?.stringValue else {
                return Self.error(id: id, code: -32602, message: "Missing tool name")
            }
            let tools = await provider.tools()
            guard tools.contains(where: { $0.name == name }) else {
                return Self.error(id: id, code: -32602, message: "Unknown tool: \(name)")
            }
            let arguments = params["arguments"]?.objectValue ?? [:]
            let result = await provider.call(name, arguments: arguments, client: client)
            return Self.result(id: id, result.json)
        default:
            return Self.error(id: id, code: -32601, message: "Method not found")
        }
    }

    static func result(id: MCPJSON, _ result: MCPJSON) -> Data {
        MCPJSON.object(["jsonrpc": "2.0", "id": id, "result": result]).encoded()
    }

    static func error(id: MCPJSON, code: Int, message: String) -> Data {
        MCPJSON.object(["jsonrpc": "2.0", "id": id,
                        "error": ["code": .number(Double(code)), "message": .string(message)]]).encoded()
    }
}

/// So argument parsing can return `Result<Request, MCPToolResult>`.
extension MCPToolResult: Error {}
