import CoreGraphics
import Darwin
import Foundation
import ImageIO
import XCTest
@testable import SoleilCore

private struct StubProvider: MCPToolProvider {
    func tools() async -> [MCPTool] { AIShareTools.tools }
    func call(_ name: String, arguments: [String: MCPJSON], client: MCPClientInfo) async -> MCPToolResult {
        if name == AIShareTools.listSessions {
            return MCPToolResult(content: [.text("{\"client\":\"\(client.displayName)\"}"),
                                           .image(Data([1, 2, 3]), mimeType: "image/png")])
        }
        return .failure("not_shared", "nope")
    }
    func client(_ client: MCPClientInfo, connected: Bool) async {}
}

final class MCPTests: XCTestCase {
    private func session() -> MCPProtocolSession {
        MCPProtocolSession(client: MCPClientInfo(connection: 1, processID: 1), provider: StubProvider(),
                           serverVersion: "test", instructions: "hi")
    }

    private func reply(_ session: MCPProtocolSession, _ text: String) async throws -> MCPJSON? {
        guard let data = await session.handle(Data(text.utf8)) else { return nil }
        return try JSONDecoder().decode(MCPJSON.self, from: data)
    }

    func testInitializeListAndCall() async throws {
        let mcp = session()
        let initialized = try await reply(mcp, """
        {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"claude-code","version":"2"},"capabilities":{}}}
        """)
        XCTAssertEqual(initialized?["result"]?["protocolVersion"], "2025-06-18")
        XCTAssertEqual(initialized?["result"]?["serverInfo"]?["name"], "soleil")
        XCTAssertNotNil(initialized?["result"]?["capabilities"]?["tools"])
        let notification = try await reply(mcp, #"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
        XCTAssertNil(notification)

        let list = try await reply(mcp, #"{"jsonrpc":"2.0","id":"a","method":"tools/list"}"#)
        guard case let .array(tools)? = list?["result"]?["tools"] else { return XCTFail("no tools") }
        XCTAssertEqual(tools.compactMap { $0["name"]?.stringValue },
                       ["list_sessions", "screenshot", "stop_sharing"])
        XCTAssertEqual(list?["id"], "a")

        let call = try await reply(mcp, #"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_sessions","arguments":{}}}"#)
        guard case let .array(content)? = call?["result"]?["content"] else { return XCTFail("no content") }
        XCTAssertEqual(content.first?["text"], #"{"client":"claude-code"}"#)
        XCTAssertEqual(content.last?["type"], "image")
        XCTAssertEqual(content.last?["data"], "AQID")
        XCTAssertEqual(call?["result"]?["isError"], false)
    }

    func testErrors() async throws {
        let mcp = session()
        let parse = try await reply(mcp, "{nope")
        XCTAssertEqual(parse?["error"]?["code"], -32700)
        XCTAssertEqual(parse?["id"], .null)
        let unknown = try await reply(mcp, #"{"jsonrpc":"2.0","id":3,"method":"resources/list"}"#)
        XCTAssertEqual(unknown?["error"]?["code"], -32601)
        let tool = try await reply(mcp, #"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"click"}}"#)
        XCTAssertEqual(tool?["error"]?["code"], -32602)
        let failed = try await reply(mcp, #"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"screenshot","arguments":{}}}"#)
        XCTAssertEqual(failed?["result"]?["isError"], true)
    }

    func testVersionNegotiation() {
        XCTAssertEqual(MCPProtocolSession.negotiatedVersion("2024-11-05"), "2024-11-05")
        XCTAssertEqual(MCPProtocolSession.negotiatedVersion("2026-07-28"), "2026-07-28")
        XCTAssertEqual(MCPProtocolSession.negotiatedVersion("2023-01-01"), MCPProtocolSession.supportedVersions[0])
        XCTAssertEqual(MCPProtocolSession.negotiatedVersion("bogus"), MCPProtocolSession.supportedVersions[0])
    }

    func testGeometryMapsPixelCentres() {
        // Example: (1000, 500) 800×400 shown as 400×200; (100, 50) → (1201, 601).
        let geometry = CaptureGeometry(crop: RemoteRect(x: 1000, y: 500, width: 800, height: 400),
                                       imageWidth: 400, imageHeight: 200)
        XCTAssertEqual(geometry.remotePoint(x: 100, y: 50)?.x, 1201)
        XCTAssertEqual(geometry.remotePoint(x: 100, y: 50)?.y, 601)
        XCTAssertEqual(geometry.remotePoint(x: 399, y: 199)?.x, 1799)
        XCTAssertNil(geometry.remotePoint(x: 400, y: 0))
        XCTAssertNil(geometry.remotePoint(x: -1, y: 0))
        XCTAssertEqual(CaptureGeometry.fit(RemoteRect(x: 0, y: 0, width: 3840, height: 2160), maxWidth: 1280,
                                           maxHeight: 2048).width, 1280)
        XCTAssertEqual(CaptureGeometry.fit(RemoteRect(x: 0, y: 0, width: 3840, height: 2160), maxWidth: 1280,
                                           maxHeight: 2048).height, 720)
        XCTAssertEqual(CaptureGeometry.fit(RemoteRect(x: 0, y: 0, width: 200, height: 100), maxWidth: 1280,
                                           maxHeight: 2048).width, 200)
        XCTAssertEqual(CaptureGeometry.clamp(RemoteRect(x: 1900, y: 1000, width: 100, height: 200),
                                             desktopWidth: 1920, desktopHeight: 1080),
                       RemoteRect(x: 1900, y: 1000, width: 20, height: 80))
        XCTAssertNil(CaptureGeometry.clamp(RemoteRect(x: 1920, y: 0, width: 10, height: 10),
                                           desktopWidth: 1920, desktopHeight: 1080))
    }

    func testScreenshotArguments() {
        guard case let .success(request) = AIShareTools.parseScreenshot(["session_id": "abc"]) else {
            return XCTFail("rejected")
        }
        XCTAssertEqual(request.maxWidth, 1280)
        XCTAssertEqual(request.format, .jpeg)
        XCTAssertNil(request.region)
        guard case let .success(region) = AIShareTools.parseScreenshot(
            ["session_id": "abc", "format": "png", "max_width": 800,
             "region": ["x": 10, "y": 20, "width": 300, "height": 200]]) else { return XCTFail("rejected") }
        XCTAssertEqual(region.region, RemoteRect(x: 10, y: 20, width: 300, height: 200))
        XCTAssertEqual(region.format, .png)
        for bad: [String: MCPJSON] in [[:], ["session_id": "a", "max_width": 10],
                                       ["session_id": "a", "format": "gif"],
                                       ["session_id": "a", "region": ["x": -1, "y": 0, "width": 1, "height": 1]],
                                       ["session_id": "a", "max_width": 1.5]] {
            if case .success = AIShareTools.parseScreenshot(bad) { XCTFail("accepted \(bad)") }
        }
    }

    func testShareBook() {
        var book = AIShareBook()
        let now = Date(timeIntervalSince1970: 1000)
        let profile = UUID(), live = UUID()
        book.share(AIShare(profileID: profile, liveID: live, name: "WORKPC", system: "windows",
                           startedAt: now, expiresAt: now.addingTimeInterval(60)))
        XCTAssertEqual(book.share(sessionID: live.uuidString, now: now)?.name, "WORKPC")
        let geometry = CaptureGeometry(crop: RemoteRect(x: 0, y: 0, width: 10, height: 10), imageWidth: 10, imageHeight: 10)
        book.record(AICapture(id: "c1", liveID: live, layout: 1, frame: 1, geometry: geometry, capturedAt: now))
        XCTAssertNotNil(book.capture("c1"))
        XCTAssertTrue(book.expire(now: now.addingTimeInterval(30)).isEmpty)
        XCTAssertEqual(book.expire(now: now.addingTimeInterval(61)).map(\.name), ["WORKPC"])
        XCTAssertNil(book.share(sessionID: live.uuidString, now: now))
        XCTAssertNil(book.capture("c1"))
    }

    func testEncodeCropsAndScalesBMP() throws {
        // A 40×20 frame: left half red, right half blue.
        let space = CGColorSpaceCreateDeviceRGB()
        let context = try XCTUnwrap(CGContext(data: nil, width: 40, height: 20, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: 20, height: 20))
        context.setFillColor(red: 0, green: 0, blue: 1, alpha: 1)
        context.fill(CGRect(x: 20, y: 0, width: 20, height: 20))
        let image = try XCTUnwrap(context.makeImage())
        let bmp = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(bmp, "com.microsoft.bmp" as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, nil)
        XCTAssertTrue(CGImageDestinationFinalize(destination))

        let whole = try CaptureImage.encode(bmp: bmp as Data, desktopWidth: 40, desktopHeight: 20, region: nil,
                                            maxWidth: 320, maxHeight: 320, format: .png)
        XCTAssertEqual(whole.geometry.imageWidth, 40)
        let right = try CaptureImage.encode(bmp: bmp as Data, desktopWidth: 40, desktopHeight: 20,
                                            region: RemoteRect(x: 20, y: 0, width: 20, height: 20),
                                            maxWidth: 320, maxHeight: 320, format: .png)
        XCTAssertEqual(right.geometry.crop, RemoteRect(x: 20, y: 0, width: 20, height: 20))
        let decoded = try XCTUnwrap(CGImageSourceCreateWithData(right.data as CFData, nil)
            .flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) })
        XCTAssertEqual(decoded.width, 20)
        let pixel = try XCTUnwrap(decoded.dataProvider?.data as Data?)
        XCTAssertGreaterThan(pixel[2], 200) // blue channel of the first pixel
        XCTAssertLessThan(pixel[0], 50)
        XCTAssertThrowsError(try CaptureImage.encode(bmp: bmp as Data, desktopWidth: 41, desktopHeight: 20,
                                                     region: nil, maxWidth: 320, maxHeight: 320, format: .jpeg))
    }

    func testSocketServerServesSameUserAndCleansUp() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("mcp-\(UUID().uuidString.prefix(8))")
        let path = directory.appendingPathComponent("mcp.sock").path
        let closed = expectation(description: "closed")
        let server = MCPSocketServer(socketPath: path, makeSession: { info in
            MCPProtocolSession(client: info, provider: StubProvider(), serverVersion: "t", instructions: "")
        }, onClose: { _ in closed.fulfill() })
        try server.start()
        defer { server.stop(); try? FileManager.default.removeItem(at: directory) }
        var info = stat()
        XCTAssertEqual(lstat(path, &info), 0)
        XCTAssertEqual(info.st_mode & 0o777, 0o600)
        XCTAssertEqual(lstat(directory.path, &info), 0)
        XCTAssertEqual(info.st_mode & 0o777, 0o700)

        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
        child.arguments = ["-c", """
        import socket, sys, json
        s = socket.socket(socket.AF_UNIX); s.settimeout(5); s.connect(sys.argv[1])
        s.sendall(b'{"jsonrpc":"2.0","id":1,"method":"ping"}\\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\\n')
        data = b''
        while data.count(b'\\n') < 2:
            data += s.recv(65536)
        ids = sorted(json.loads(l)['id'] for l in data.split(b'\\n') if l)
        assert ids == [1, 2], ids
        """, path]
        try child.run()
        child.waitUntilExit()
        XCTAssertEqual(child.terminationStatus, 0)
        wait(for: [closed], timeout: 5)
    }
}
