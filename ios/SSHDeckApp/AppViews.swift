import SSHDeckCore
import SwiftUI

extension Color {
    static let soleilBlue = Color(red: 45 / 255, green: 114 / 255, blue: 222 / 255)
}

@main
struct SSHDeckApp: App {
    private let startup: Result<DeckModel, any Error>

    init() {
        LaunchMeasurement.begin()
        startup = Result { try DeckModel() }
    }

    var body: some Scene {
        WindowGroup {
            switch startup {
            case .success(let model): DeckRoot(model: model)
            case .failure:
                ContentUnavailableView("无法打开 Soleil", systemImage: "exclamationmark.triangle",
                                       description: Text("本机配置无法读取"))
            }
        }
    }
}

private struct DeckRoot: View {
    @ObservedObject var model: DeckModel
    @Environment(\.scenePhase) var scene

    var body: some View {
        ZStack {
            AppWebView(model: model)
                .ignoresSafeArea(.all, edges: [.top, .bottom])
                .accessibilityHidden(model.locked || model.temporarilyHidden)
                .allowsHitTesting(!model.locked && !model.temporarilyHidden)
                .privacySensitive()
            if model.temporarilyHidden {
                Rectangle().fill(.background).ignoresSafeArea()
            }
            if model.locked { LockView(model: model) }
        }
        .preferredColorScheme(model.unlockedTheme == "system" ? nil : (model.unlockedTheme == "dark" ? .dark : .light))
        .onChange(of: scene) { _, next in Task { await model.setScene(next) } }
        // UIKit may suspend the scene while its share sheet is still presented.
        // Revoke transient ports and previews synchronously before suspension.
        .onReceive(NotificationCenter.default.publisher(for: UIScene.didEnterBackgroundNotification)) { _ in
            model.revokeForeground()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willTerminateNotification)) { _ in
            model.clearSoleil()
        }
        .sheet(item: $model.handoff, onDismiss: { model.finishHandoff() }) { share in
            RdpShareSheet(handoff: share)
        }
        .sheet(item: $model.sheet) { sheet in
            switch sheet {
            case .pair: PairSheet(model: model)
            case .lockSetup: LockSetup(model: model)
            }
        }
        .alert(item: $model.trustDialog) { request in
            Alert(title: Text("确认主机指纹"),
                  message: Text("\(request.prompt.title) · \(request.prompt.address)\n\(request.prompt.type)\n\(request.prompt.fingerprint)"),
                  primaryButton: .default(Text("信任并连接"), action: { model.closeTrust(true) }),
                  secondaryButton: .cancel(Text("取消"), action: { model.closeTrust(false) }))
        }
    }
}

private struct LockView: View {
    @ObservedObject var model: DeckModel
    @State private var pin = ""
    @State private var busy = false

    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "lock.shield").font(.system(size: 38, weight: .light)).foregroundStyle(.tint)
            Text("Soleil").font(.largeTitle.weight(.semibold))
            Text("应用已锁定").font(.subheadline).foregroundStyle(.secondary)
                .accessibilityIdentifier("app-locked")
            if model.access.hasSystemPasscode {
                Button("使用设备验证") { unlock(usePIN: false) }.buttonStyle(.borderedProminent).disabled(busy)
            }
            if model.access.hasPIN {
                SecureField("应用锁密码", text: $pin)
                    .textContentType(.password).keyboardType(.numberPad).textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("app-lock-pin")
                Button("解锁") { unlock(usePIN: true) }.buttonStyle(.borderedProminent).disabled(busy || pin.isEmpty)
            }
            if let message = model.lockMessage { Text(message).font(.footnote).foregroundStyle(.red) }
        }
        .padding(30)
        .frame(maxWidth: 400)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background {
            if model.lite { Color(uiColor: .systemBackground).ignoresSafeArea() }
            else { Rectangle().fill(.regularMaterial).ignoresSafeArea() }
        }
        .tint(.soleilBlue)
    }

    private func unlock(usePIN: Bool) {
        busy = true
        let value = pin
        pin = ""
        Task {
            defer { busy = false }
            do {
                let accepted = if usePIN { try await model.access.verify(value) }
                    else { await model.access.localAuthentication() }
                if accepted { await model.unlocked() }
                else { model.lockMessage = AppError.lockFailed.localizedDescription }
            } catch { model.lockMessage = error.localizedDescription }
        }
    }
}

private struct LockSetup: View {
    @ObservedObject var model: DeckModel
    @Environment(\.dismiss) var dismiss
    @State private var pin = ""
    @State private var confirmation = ""
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if model.access.hasSystemPasscode {
                        Button(model.access.enabled ? "使用设备验证关闭" : "使用 Face ID、Touch ID 或设备密码") {
                            finish(usePIN: false)
                        }
                        .disabled(busy)
                    }
                    if !model.access.enabled || model.access.hasPIN {
                        SecureField("6 至 12 位数字密码", text: $pin)
                            .keyboardType(.numberPad).textContentType(.newPassword)
                            .accessibilityIdentifier("lock-setup-pin")
                        if !model.access.enabled {
                            SecureField("再次输入", text: $confirmation)
                                .keyboardType(.numberPad).textContentType(.newPassword)
                                .accessibilityIdentifier("lock-setup-confirm")
                        }
                        Button(model.access.enabled ? "验证密码并关闭" : "启用应用锁密码") { finish(usePIN: true) }
                            .disabled(pin.isEmpty || busy)
                            .accessibilityIdentifier("lock-setup-save")
                    }
                    if let error { Text(error).foregroundStyle(.red) }
                } header: {
                    Text(model.access.enabled ? "关闭应用锁" : "解锁方式")
                } footer: {
                    Text("开启后，Soleil 切到后台时自动上锁。")
                }
            }
            .navigationTitle("应用锁")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } } }
        }
    }

    private func finish(usePIN: Bool) {
        if usePIN && !model.access.enabled && pin != confirmation {
            error = "两次密码输入不一致"
            return
        }
        busy = true
        let value = usePIN ? pin : nil
        pin = ""
        confirmation = ""
        Task {
            defer { busy = false }
            do {
                if model.access.enabled { try await model.access.disable(pin: value) }
                else { try await model.access.enable(pin: value) }
                model.preferencesChanged()
                dismiss()
            } catch { self.error = error.localizedDescription }
        }
    }
}
