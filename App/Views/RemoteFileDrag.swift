import AppKit
import SoleilCore
import UniformTypeIdentifiers

/// A row dragged out of a file window, as another file window reads it: which window (so which
/// host and connection) and which remote item. Finder and other apps take the file promise instead.
struct RemoteFileDrag: Codable {
    static let type = UTType(exportedAs: "io.github.leoing7.soleil.remote-file", conformingTo: .data)

    let window: UUID
    let path: String
    let name: String
    let kind: String

    init(window: UUID, file: RemoteFile) {
        self.window = window
        path = file.path
        name = file.name
        kind = file.kind.rawValue
    }

    var file: RemoteFile { RemoteFile(name: name, path: path, kind: RemoteFile.Kind(rawValue: kind) ?? .file) }

    func register(on provider: NSItemProvider) {
        guard let data = try? JSONEncoder().encode(self) else { return }
        provider.registerDataRepresentation(forTypeIdentifier: Self.type.identifier, visibility: .ownProcess) { completion in
            completion(data, nil)
            return nil
        }
    }

    /// The dragged rows, or nil when the drop came from outside Soleil's file windows.
    @MainActor
    static func load(from providers: [NSItemProvider]) async -> [RemoteFileDrag]? {
        let ours = providers.filter { $0.hasItemConformingToTypeIdentifier(type.identifier) }
        guard !ours.isEmpty else { return nil }
        var drags: [RemoteFileDrag] = []
        for provider in ours {
            let data: Data? = await withCheckedContinuation { continuation in
                _ = provider.loadDataRepresentation(forTypeIdentifier: type.identifier) { data, _ in
                    continuation.resume(returning: data)
                }
            }
            if let data, let drag = try? JSONDecoder().decode(RemoteFileDrag.self, from: data) { drags.append(drag) }
        }
        return drags
    }

    @MainActor
    static func loadURLs(from providers: [NSItemProvider]) async -> [URL] {
        var urls: [URL] = []
        for provider in providers where provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            let url: URL? = await withCheckedContinuation { continuation in
                _ = provider.loadObject(ofClass: URL.self) { url, _ in continuation.resume(returning: url) }
            }
            if let url, url.isFileURL { urls.append(url) }
        }
        return urls
    }
}
