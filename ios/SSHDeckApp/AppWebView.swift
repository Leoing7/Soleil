import Foundation
import SSHDeckCore
import SwiftUI
import UIKit
@preconcurrency import WebKit

struct WebRequest: Decodable {
    let id: Int
    let method: String
    let params: RPCValue?
}

struct AppWebView: UIViewRepresentable {
    let model: DeckModel

    func makeCoordinator() -> DeckWebBridge { DeckWebBridge(model: model) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.setURLSchemeHandler(DeckBundleScheme(), forURLScheme: "sshdeck-app")
        config.userContentController.add(WeakReceiver(context.coordinator), name: "sshdeck")
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.contentInsetAdjustmentBehavior = .never
        context.coordinator.bind(view)
        view.load(URLRequest(url: DeckBundleScheme.entry))
        return view
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    static func dismantleUIView(_ uiView: WKWebView, coordinator: DeckWebBridge) {
        uiView.stopLoading()
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "sshdeck")
        coordinator.unbind(uiView)
    }
}

@MainActor
private final class WeakReceiver: NSObject, WKScriptMessageHandler {
    weak var bridge: DeckWebBridge?

    init(_ bridge: DeckWebBridge) { self.bridge = bridge }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        bridge?.receive(message)
    }
}

@MainActor
final class DeckWebBridge: NSObject, WKNavigationDelegate, WKUIDelegate {
    private let model: DeckModel
    private weak var browser: WKWebView?
    private var generation = 0
    private var preparedSmoke = false
    private var didRender = false

    init(model: DeckModel) { self.model = model }

    func bind(_ view: WKWebView) {
        browser = view
        model.eventSink = self
    }

    func unbind(_ view: WKWebView) {
        guard browser === view else { return }
        generation += 1
        browser = nil
        if model.eventSink === self { model.eventSink = nil }
    }

    func sendEvent(_ name: String, _ data: RPCValue) {
        send(.object(["event": .string(name), "data": data]))
    }

    func receive(_ message: WKScriptMessage) {
        guard message.name == "sshdeck", message.webView === browser, message.frameInfo.isMainFrame,
              message.frameInfo.request.url == DeckBundleScheme.entry,
              let value = message.body as? String, value.utf8.count <= 768 * 1024,
              let request = try? JSONDecoder().decode(WebRequest.self, from: Data(value.utf8)),
              request.id > 0, request.method.utf8.count <= 80 else { return }
        model.eventSink = self
        let document = generation
        Task { [weak self] in
            guard let self, generation == document else { return }
            do {
                let result: RPCValue
                switch request.method {
                case "app.rendered":
                    if !didRender {
                        didRender = true
                        LaunchMeasurement.report()
                    }
                    result = .bool(true)
                #if DEBUG && targetEnvironment(simulator)
                case "app.smokeTraffic":
                    result = try await model.fixtureTraffic()
                case "app.smokeDone":
                    if let requested = model.requestedScreen, request.params?["screen"].string == requested {
                        LaunchMeasurement.log("SSHDECK_SMOKE_DONE \(requested)")
                    }
                    result = .bool(true)
                #endif
                default:
                    if let feedback = model.mobileFeedback(request) { result = feedback }
                    else { result = try await model.handle(request) }
                }
                guard generation == document else { return }
                send(.object(["id": .int(request.id), "result": result]))
                if request.method == "app.rendered" { await smoke() }
            } catch {
                guard generation == document else { return }
                let reason = (error as? any LocalizedError)?.errorDescription ?? "操作失败"
                send(.object(["id": .int(request.id), "error": .object(["message": .string(reason)])]))
            }
        }
    }

    private func send(_ value: RPCValue) {
        guard let encoded = try? JSONEncoder().encode(value), let raw = String(data: encoded, encoding: .utf8),
              let browser else { return }
        Task { [weak browser] in
            _ = try? await browser?.callAsyncJavaScript(
                "window.sshDeckReceive(message)", arguments: ["message": raw], in: nil, contentWorld: .page
            )
        }
    }

    private func smoke() async {
        #if DEBUG && targetEnvironment(simulator)
        guard !preparedSmoke, let name = model.requestedScreen,
              ["hosts", "privacy", "terminal", "quick", "parameters", "inspect", "files", "image", "notebook",
               "pair", "tunnels", "settings", "devices", "traffic", "disks", "lite", "lite-hosts", "ssh-preview"].contains(name)
        else { return }
        preparedSmoke = true
        do {
            guard try await model.prepareSmoke() else { return }
            _ = try await browser?.callAsyncJavaScript("return await window.sshDeckSmoke(screen)",
                                                       arguments: ["screen": name], in: nil, contentWorld: .page)
        } catch { LaunchMeasurement.log("SSHDECK_SMOKE_ERROR \(name) \(type(of: error)) \((error as NSError).code)") }
        #endif
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        let initial = navigationAction.request.url == DeckBundleScheme.entry
            && navigationAction.targetFrame?.isMainFrame == true && navigationAction.navigationType == .other
        return initial ? .allow : .cancel
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        generation += 1
        webView.load(URLRequest(url: DeckBundleScheme.entry))
    }
}

@MainActor
private final class DeckBundleScheme: NSObject, WKURLSchemeHandler {
    static let entry = URL(string: "sshdeck-app://bundle/index.html")!
    private static let contentTypes: [String: String] = ["html": "text/html; charset=utf-8",
        "js": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8"]
    private static func isResource(_ name: String) -> Bool {
        name.wholeMatch(of: /[a-z0-9-]+\.(html|css|js)/) != nil
    }

    static let csp = "default-src 'none'; script-src 'self' sshdeck-app:; style-src 'self' sshdeck-app: 'unsafe-inline'; "
        + "img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; "
        + "base-uri 'none'; frame-ancestors 'none'; frame-src 'none'; form-action 'none'; worker-src 'none'"

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url, let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "sshdeck-app", parts.host == "bundle", parts.port == nil,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              ["GET", "HEAD"].contains(task.request.httpMethod ?? "GET"),
              parts.percentEncodedPath.hasPrefix("/") else {
            task.didFailWithError(URLError(.unsupportedURL))
            return
        }
        let name = String(parts.percentEncodedPath.dropFirst())
        guard Self.isResource(name), let mime = Self.contentTypes[(name as NSString).pathExtension],
              let directory = Bundle.main.url(forResource: "web", withExtension: nil)?.resolvingSymlinksInPath(),
              let payload = try? Self.read(name, in: directory),
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
                "Content-Type": mime, "Content-Length": String(payload.count),
                "Content-Security-Policy": Self.csp, "X-Content-Type-Options": "nosniff",
                "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*",
              ]) else {
            task.didFailWithError(URLError(.resourceUnavailable))
            return
        }
        task.didReceive(response)
        if task.request.httpMethod != "HEAD" { task.didReceive(payload) }
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}

    private static func read(_ name: String, in directory: URL) throws -> Data {
        let candidate = directory.appendingPathComponent(name).resolvingSymlinksInPath()
        guard candidate.deletingLastPathComponent().standardizedFileURL == directory.standardizedFileURL,
              candidate.pathComponents.starts(with: Bundle.main.bundleURL.resolvingSymlinksInPath().pathComponents)
        else { throw URLError(.unsupportedURL) }
        return try Data(contentsOf: candidate, options: .mappedIfSafe)
    }
}

@MainActor
enum LaunchMeasurement {
    private static var started = 0.0

    static func begin() { started = ProcessInfo.processInfo.systemUptime }

    static func log(_ line: String) {
        #if DEBUG
        FileHandle.standardError.write(Data((line + "\n").utf8))
        #endif
    }

    static func report() {
        #if DEBUG
        let elapsed = (ProcessInfo.processInfo.systemUptime - started) * 1_000
        var report = task_vm_info_data_t()
        var words = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
        let result = withUnsafeMutablePointer(to: &report) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: Int(words)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &words)
            }
        }
        let footprint = result == KERN_SUCCESS ? report.phys_footprint : 0
        log("SSHDECK_LAUNCH_METRICS elapsed_ms=\(Int(elapsed.rounded())) footprint_bytes=\(footprint)")
        #endif
    }
}
