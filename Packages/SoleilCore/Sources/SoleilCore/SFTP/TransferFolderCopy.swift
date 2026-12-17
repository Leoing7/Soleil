import Foundation

extension TransferFolder {
    /// Publishes complete copies in the share, preserving an existing file of the same name.
    public static func copy(_ sources: [URL], into directory: URL) throws {
        let manager = FileManager.default
        for source in sources {
            try Task.checkCancellation()
            let name = source.lastPathComponent
            guard source.isFileURL, RemotePath.isSafeName(name) else { throw TransferError.unsupportedItem(name) }
            let plan = try TransferPlan.upload(source)
            let part = directory.appendingPathComponent(".\(UUID().uuidString).soleil-part")
            do {
                for item in plan.items {
                    try Task.checkCancellation()
                    let target = item.relativePath.isEmpty ? part : part.appendingPathComponent(item.relativePath)
                    switch item.kind {
                    case .directory:
                        try manager.createDirectory(at: target, withIntermediateDirectories: true)
                    case .file:
                        try manager.copyItem(at: URL(fileURLWithPath: item.source), to: target)
                    }
                }
                let destination = TransferPlan.freeLocalURL(in: directory, name: name)
                try manager.moveItem(at: part, to: destination)
            } catch {
                try? manager.removeItem(at: part)
                throw error
            }
        }
    }
}
