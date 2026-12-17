import XCTest
@testable import SoleilCore

final class TransferFolderCopyTests: XCTestCase {
    func testCopiesFoldersWithoutOverwritingOrFollowingLinks() throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let source = root.appendingPathComponent("tree")
        let target = root.appendingPathComponent("share")
        try manager.createDirectory(at: source, withIntermediateDirectories: true)
        try manager.createDirectory(at: target, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: root) }

        let content = Data("test data".utf8)
        try content.write(to: source.appendingPathComponent("readme.txt"))
        try manager.createSymbolicLink(atPath: source.appendingPathComponent("link").path,
                                       withDestinationPath: "readme.txt")
        try Data("existing".utf8).write(to: target.appendingPathComponent("tree"))

        try TransferFolder.copy([source], into: target)
        XCTAssertEqual(try Data(contentsOf: target.appendingPathComponent("tree")), Data("existing".utf8))
        let copied = target.appendingPathComponent("tree (2)")
        XCTAssertEqual(try manager.contentsOfDirectory(atPath: copied.path), ["readme.txt"])
        XCTAssertEqual(try Data(contentsOf: copied.appendingPathComponent("readme.txt")), content)
        XCTAssertEqual(Set(try manager.contentsOfDirectory(atPath: target.path)), ["tree", "tree (2)"])
    }
}
