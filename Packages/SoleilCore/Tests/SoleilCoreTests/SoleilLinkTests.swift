import Foundation
@testable import SoleilCore
import XCTest

final class SoleilLinkTests: XCTestCase {
    func testParsesActionsAndDevice() throws {
        XCTAssertEqual(SoleilLink.parse(URL(string: "soleil://connect/Mac%20mini")!),
                       SoleilLink(action: .connect, device: "Mac mini"))
        XCTAssertEqual(SoleilLink.parse(URL(string: "SOLEIL://Wake?device=%E5%8A%9E%E5%85%AC%E5%AE%A4")!),
                       SoleilLink(action: .wake, device: "办公室"))
        XCTAssertEqual(SoleilLink.parse(URL(string: "soleil://files?name=NAS")!)?.action, .files)
        XCTAssertEqual(SoleilLink.parse(URL(string: "soleil://disconnect/x")!)?.action, .disconnect)
        XCTAssertNil(SoleilLink.parse(URL(string: "soleil://delete/x")!))
        XCTAssertNil(SoleilLink.parse(URL(string: "soleil://connect")!))
        XCTAssertNil(SoleilLink.parse(URL(string: "https://connect/x")!))
        XCTAssertNil(SoleilLink.parse(URL(string: "soleil://connect/x?host=evil.example")!), "never an address")
        XCTAssertNil(SoleilLink.parse(URL(string: "soleil://connect?device=x&password=1")!))
        XCTAssertNil(SoleilLink.parse(URL(string: "soleil://connect?device=a%0Ab")!))
        XCTAssertEqual(SoleilLink.parse(URL(string: "leordp://connect/NAS")!),
                       SoleilLink(action: .connect, device: "NAS"), "links saved under the old name")
    }

    func testResolvesSavedDevicesOnly() {
        let mini = ConnectionProfile(name: "Mac mini", host: "192.168.50.198")
        let twinA = ConnectionProfile(name: "PC", host: "a")
        let twinB = ConnectionProfile(name: "pc", host: "b")
        let all = [mini, twinA, twinB]
        XCTAssertEqual(SoleilLink.resolve("mac MINI", in: all), .found(mini))
        XCTAssertEqual(SoleilLink.resolve(mini.id.uuidString, in: all), .found(mini))
        XCTAssertEqual(SoleilLink.resolve("PC", in: all), .ambiguous)
        XCTAssertEqual(SoleilLink.resolve(twinB.id.uuidString.lowercased(), in: all), .found(twinB))
        XCTAssertEqual(SoleilLink.resolve("192.168.50.198", in: all), .notFound, "addresses are not names")

        let url = SoleilLink.url(.connect, for: mini)
        XCTAssertEqual(url.absoluteString, "soleil://connect/\(mini.id.uuidString)")
        XCTAssertEqual(SoleilLink.parse(url).map { SoleilLink.resolve($0.device, in: all) }, .found(mini))
    }
}
