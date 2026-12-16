@preconcurrency import AVFoundation
import SSHDeckCore
import SwiftUI
import UIKit

struct PairSheet: View {
    @ObservedObject var model: DeckModel
    @Environment(\.dismiss) var dismiss
    @State private var uri = ""
    @State private var transfer: PairTransfer?
    @State private var request: Task<Void, Never>?
    @State private var scanning = false
    @State private var busy = false
    @State private var message: String?
    @State private var imported: ImportCounts?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    Label("桌面配置", systemImage: "qrcode")
                        .font(.system(.largeTitle, design: .rounded, weight: .semibold))
                    if let imported {
                        Label("已导入 \(imported.hosts) 台主机", systemImage: "checkmark.circle.fill")
                            .font(.title2.weight(.semibold))
                            .accessibilityIdentifier("pair-imported")
                        Text("远程桌面 \(imported.devices) 台")
                        Text("隧道 \(imported.tunnels) 条 · 笔记本 \(imported.notebook) 项")
                            .foregroundStyle(.secondary)
                        Button("完成") { dismiss() }.buttonStyle(.borderedProminent)
                    } else if let transfer {
                        preview(transfer.summary)
                        Button("确认导入") { apply(transfer) }
                            .buttonStyle(.borderedProminent).disabled(busy)
                            .accessibilityIdentifier("pair-confirm")
                    } else {
                        Text("在桌面 Soleil 选择要分享的配置，然后扫描一次性二维码。")
                            .foregroundStyle(.secondary)
                        #if targetEnvironment(simulator)
                        Label("在模拟器中可粘贴配对链接", systemImage: "iphone")
                            .font(.subheadline).foregroundStyle(.secondary)
                        #else
                        Button { enableCamera() } label: { Label("扫描二维码", systemImage: "qrcode.viewfinder") }
                            .buttonStyle(.borderedProminent).disabled(busy)
                        #endif
                        VStack(alignment: .leading, spacing: 10) {
                            Text("配对链接").font(.headline)
                            SecureField("sshdeck://pair?…", text: $uri)
                                .textFieldStyle(.roundedBorder).keyboardType(.URL)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                                .accessibilityIdentifier("pair-uri")
                            Button("读取配置") {
                                let link = uri.trimmingCharacters(in: .whitespacesAndNewlines)
                                uri = ""
                                fetch { try await model.receivePair(link) }
                            }
                            .buttonStyle(.borderedProminent).disabled(uri.isEmpty || busy)
                        }
                        #if DEBUG && targetEnvironment(simulator)
                        if model.fixturePort != nil {
                            Button("读取本机测试二维码") { fetch { try await model.fixtureTransfer() } }
                                .buttonStyle(.bordered).disabled(busy)
                                .accessibilityIdentifier("pair-fixture")
                        }
                        #endif
                    }
                    if busy { ProgressView() }
                    if let message { Text(message).font(.footnote).foregroundStyle(.red) }
                }
                .frame(maxWidth: 520, alignment: .leading)
                .padding(26)
                .frame(maxWidth: .infinity, alignment: .center)
            }
            .navigationTitle("扫码配对")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
            .accessibilityIdentifier("pair-sheet")
            .tint(.soleilBlue)
        }
        .sheet(isPresented: $scanning) {
            QRScanner { text in
                scanning = false
                if let text { fetch { try await model.receivePair(text) } }
                else { message = "相机无法使用，请粘贴配对链接" }
            }
            .ignoresSafeArea()
        }
        .onDisappear {
            request?.cancel()
            uri = ""
            transfer = nil
        }
    }

    private func preview(_ summary: PairSummary) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("导入预览").font(.title2.weight(.semibold))
            LabeledContent("主机", value: "\(summary.hosts)")
            LabeledContent("隧道", value: "\(summary.tunnels)")
            LabeledContent("受信指纹", value: "\(summary.knownHosts)")
            LabeledContent("远程桌面", value: "\(summary.devices)")
            LabeledContent("笔记本", value: "\(summary.notebook)")
            if summary.hasCredentials || summary.hasPrivateKeys {
                Label("导入的凭据将保存到本机钥匙串", systemImage: "key")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(18)
        .background {
            let shape = RoundedRectangle(cornerRadius: 16)
            if model.lite { shape.fill(Color(uiColor: .secondarySystemBackground)) }
            else { shape.fill(.thinMaterial) }
        }
    }

    private func fetch(_ action: @escaping @MainActor () async throws -> PairTransfer) {
        request?.cancel()
        busy = true
        message = nil
        request = Task {
            defer { if !Task.isCancelled { busy = false } }
            do {
                let received = try await action()
                try Task.checkCancellation()
                transfer = received
            } catch is CancellationError {} catch { message = error.localizedDescription }
        }
    }

    private func apply(_ staged: PairTransfer) {
        busy = true
        request = Task {
            defer { busy = false }
            do {
                imported = try await model.commitPair(staged)
                transfer = nil
            } catch {
                transfer = nil
                message = error.localizedDescription
            }
        }
    }

    private func enableCamera() {
        Task {
            let access = await AVCaptureDevice.requestAccess(for: .video)
            if access { scanning = true }
            else { message = "未授权相机访问，可粘贴配对链接" }
        }
    }
}

private struct QRScanner: UIViewControllerRepresentable {
    let result: (String?) -> Void

    func makeUIViewController(context: Context) -> CameraReader {
        CameraReader(result: result)
    }

    func updateUIViewController(_ uiViewController: CameraReader, context: Context) {}
}

@MainActor
private final class CameraReader: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let result: (String?) -> Void
    private let capture = AVCaptureSession()
    private let cameraQueue = DispatchQueue(label: "dev.sshdeck.camera")
    private var preview: AVCaptureVideoPreviewLayer?
    private var complete = false

    init(result: @escaping (String?) -> Void) {
        self.result = result
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        let output = AVCaptureMetadataOutput()
        guard let camera = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: camera),
              capture.canAddInput(input), capture.canAddOutput(output)
        else { Task { result(nil) }; return }
        capture.addInput(input)
        capture.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = [.qr]
        let preview = AVCaptureVideoPreviewLayer(session: capture)
        preview.videoGravity = .resizeAspectFill
        view.layer.addSublayer(preview)
        self.preview = preview

        var configuration = UIButton.Configuration.filled()
        configuration.title = "关闭"
        configuration.cornerStyle = .medium
        configuration.baseBackgroundColor = .systemBackground
        configuration.baseForegroundColor = .label
        configuration.contentInsets = NSDirectionalEdgeInsets(top: 8, leading: 14, bottom: 8, trailing: 14)
        let close = UIButton(configuration: configuration)
        close.addTarget(self, action: #selector(cancel), for: .touchUpInside)
        close.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(close)
        NSLayoutConstraint.activate([
            close.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 18),
            close.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 14),
        ])
        cameraQueue.async { [capture] in capture.startRunning() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        cameraQueue.async { [capture] in capture.stopRunning() }
    }

    @objc private func cancel() { dismiss(animated: true) }

    nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject],
                                    from connection: AVCaptureConnection) {
        guard let code = objects.compactMap({ ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue })
            .first(where: { $0.hasPrefix("sshdeck://pair?") && $0.utf8.count <= 256 }) else { return }
        Task { @MainActor in
            guard !complete else { return }
            complete = true
            result(code)
        }
    }
}
