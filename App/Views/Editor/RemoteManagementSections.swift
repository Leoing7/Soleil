import AppKit
import SoleilCore
import SwiftUI

/// Editor "SSH 与运维" page: the SSH server's system, how rescue restarts the remote desktop
/// service, and keeping the server awake (R).
struct RemoteManagementSection: View {
    @Binding var profile: ConnectionProfile
    /// Problems with the restart method, shown under it.
    var issues: [ValidationIssue] = []
    /// A fold-out on its page.
    var fold: FoldState = .open

    private var summary: String {
        guard profile.tunnel.isConfigured else { return "需要先填写 SSH 服务器" }
        let system = profile.remote.system.map(\.title) ?? detectedTitle
        return system + (profile.remote.preventRemoteSleep ? " · 阻止睡眠" : "")
    }

    private var system: RemoteSystem? { profile.remoteSystem }

    var body: some View {
        FoldedSection("远程管理", summary: summary, fold: fold) {
            Group {
                Picker("远程系统", selection: $profile.remote.system) {
                    Text(detectedTitle).tag(RemoteSystem?.none)
                    ForEach(RemoteSystem.allCases, id: \.self) { Text($0.title).tag(RemoteSystem?.some($0)) }
                }
                Picker("远程桌面服务在 SSH 服务器上", selection: $profile.remote.serviceOnSSHServer) {
                    ForEach(RemoteManagementOptions.ServiceOnSSHServer.allCases, id: \.self) {
                        Text($0.title).tag($0)
                    }
                }
                Picker("重启远程桌面服务", selection: $profile.remote.serviceRestart.method) {
                    ForEach(RDPServiceRestart.Method.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                switch profile.remote.serviceRestart.method {
                case .automatic:
                    EmptyView()
                case .launchAgent:
                    TextField("LaunchAgent 标签", text: $profile.remote.serviceRestart.launchAgentLabel,
                              prompt: Text("例如 com.example.rdp-server"))
                        .font(SoleilTheme.monospaced)
                case .application:
                    TextField("App 名称或路径", text: $profile.remote.serviceRestart.application,
                              prompt: Text("例如 ProRDP Scroll"))
                case .custom:
                    TextField("命令", text: $profile.remote.serviceRestart.customCommand,
                              prompt: Text("输入重启命令"))
                        .font(SoleilTheme.monospaced)
                }
                FieldIssue(issues: issues)
                Toggle("会话期间阻止远程电脑睡眠", isOn: $profile.remote.preventRemoteSleep)
                    .disabled(system == .windows)
                    .help("需要 SSH 密钥登录，支持 macOS 和 Linux")
            }
            .disabled(!profile.tunnel.isConfigured)
        }
    }

    private var detectedTitle: String {
        guard !profile.remote.detectedFor.isEmpty, profile.remote.detectedFor == profile.tunnel.summary,
              let detected = profile.remote.detectedSystem else { return "自动识别" }
        return "自动识别（\(detected.title)）"
    }
}

/// Certificates and host keys this Mac trusts for the device; "忘记" removes one.
struct HostIdentitySection: View {
    let profile: ConnectionProfile
    @State private var certificates: [RDPCertificateStore.Certificate] = []
    @State private var missingCertificates: [String] = []
    @State private var hostKeys: [KnownHosts.Key] = []
    @State private var message: String?
    @State private var reload = 0

    var body: some View {
        Section {
            ForEach(certificates, id: \.fileURL) { certificate in
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text("RDP 证书 · \(certificate.host):\(String(certificate.port))").bold()
                        Spacer()
                        Button("忘记") { forget(certificate) }
                            .help("确认服务器更换了证书后使用")
                            .controlSize(.small)
                    }
                    Text(certificate.fingerprint)
                        .font(SoleilTheme.monospaced)
                        .textSelection(.enabled)
                    Text(details(certificate))
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.secondaryText)
                }
            }
            ForEach(missingCertificates, id: \.self) { endpoint in
                LabeledContent("RDP 证书 · \(endpoint)", value: "还没有记录")
            }
            if profile.tunnel.isConfigured {
                if hostKeys.isEmpty {
                    LabeledContent("SSH 主机密钥 · \(sshName)", value: "还没有记录")
                } else {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            Text("SSH 主机密钥 · \(sshName)").bold()
                            Spacer()
                            Button("忘记") { forgetHostKeys() }
                                .help("确认服务器更换了主机密钥后使用")
                                .controlSize(.small)
                        }
                        ForEach(hostKeys, id: \.self) { key in
                            Text("\(key.type)  \(key.fingerprint)")
                                .font(SoleilTheme.monospaced)
                                .textSelection(.enabled)
                        }
                    }
                }
            }
            if let message {
                Text(message).font(.caption).foregroundStyle(SoleilTheme.warning)
            }
        } header: {
            Text("证书和主机密钥")
        }
        .task(id: "\(profile.id)-\(profile.tunnel.summary)-\(profile.host):\(profile.port)-\(reload)") { await load() }
    }

    private var sshName: String {
        KnownHosts.name(host: profile.tunnel.serverHost, port: profile.tunnel.port)
    }

    private func details(_ certificate: RDPCertificateStore.Certificate) -> String {
        var parts: [String] = []
        if !certificate.subject.isEmpty { parts.append("主题 \(certificate.subject)") }
        if !certificate.issuer.isEmpty { parts.append("颁发者 \(certificate.issuer)") }
        if let start = certificate.notBefore, let end = certificate.notAfter {
            parts.append("有效期 \(start.formatted(date: .numeric, time: .omitted)) – \(end.formatted(date: .numeric, time: .omitted))")
        }
        return parts.joined(separator: " · ")
    }

    private func load() async {
        let endpoints = RDPCertificateStore.endpoints(for: profile)
        var found: [RDPCertificateStore.Certificate] = []
        var missing: [String] = []
        for endpoint in endpoints {
            if let certificate = RDPCertificateStore.certificate(host: endpoint.host, port: endpoint.port) {
                found.append(certificate)
            } else {
                missing.append("\(endpoint.host):\(endpoint.port)")
            }
        }
        certificates = found
        missingCertificates = missing
        hostKeys = profile.tunnel.isConfigured
            ? await KnownHosts.keys(host: profile.tunnel.serverHost, port: profile.tunnel.port) : []
    }

    private func forget(_ certificate: RDPCertificateStore.Certificate) {
        do {
            try RDPCertificateStore.forget(host: certificate.host, port: certificate.port)
            message = nil
        } catch {
            message = error.localizedDescription
        }
        reload += 1
    }

    private func forgetHostKeys() {
        Task {
            do {
                try await KnownHosts.forget(host: profile.tunnel.serverHost, port: profile.tunnel.port)
                message = nil
            } catch {
                message = error.localizedDescription
            }
            reload += 1
        }
    }
}

/// After host info found the system, suggest a matching icon; nothing changes until chosen.
struct RemoteIconSuggestionRow: View {
    @Binding var profile: ConnectionProfile
    @AppStorage("RemoteIconSuggestionsDeclined") private var declinedIcons = ""

    var body: some View {
        if let suggestion, !declinedIcons.split(separator: ";").contains(Substring(key(suggestion))) {
            let icon = DeviceIconCatalog.icon(for: suggestion)
            HStack {
                Label("主机信息显示这是 \(icon.title)", systemImage: icon.symbol)
                    .foregroundStyle(SoleilTheme.secondaryText)
                Spacer()
                Button("不用") { declinedIcons += key(suggestion) + ";" }
                    .controlSize(.small)
                Button("使用这个图标") { profile.iconID = suggestion }
                    .controlSize(.small)
            }
            .font(.callout)
        }
    }

    private func key(_ icon: String) -> String { "\(profile.id.uuidString):\(icon)" }

    private var suggestion: String? {
        guard let cached = RemoteHostStore.hostInfo.load(CachedHostInfo.self, for: profile.id),
              cached.server == profile.tunnel.summary else { return nil }
        let icon = cached.info.system.suggestedIconID(modelName: cached.info.modelName)
        return icon == profile.iconID ? nil : icon
    }
}

/// Settings › 防止休眠.
struct SleepSettingsSection: View {
    @AppStorage(AppSettingsKey.preventSleepDuringSessions)
    private var duringSessions = AppSettings.defaultPreventSleepDuringSessions
    @AppStorage(AppSettingsKey.preventSleepDuringTransfers)
    private var duringTransfers = AppSettings.defaultPreventSleepDuringTransfers
    @AppStorage(AppSettingsKey.keepDisplayAwakeDuringSessions)
    private var keepDisplayAwake = AppSettings.defaultKeepDisplayAwakeDuringSessions

    var body: some View {
        Section {
            Toggle("远程会话进行中时不进入睡眠", isOn: $duringSessions)
                .help("保持唤醒时仍可合盖休眠")
            Toggle("文件传输时不进入睡眠", isOn: $duringTransfers)
                .help("保持唤醒时仍可合盖休眠")
            Toggle("会话期间保持屏幕常亮", isOn: $keepDisplayAwake)
        } header: {
            Text("防止休眠")
        }
    }
}
