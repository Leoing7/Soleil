import SoleilCore
import SwiftUI

/// A connection refused because the RDP certificate or the SSH host key differs from the
/// recorded one.
enum HostIdentityChange: Equatable {
    case certificate(RDPCertificateStore.Change)
    case hostKey(host: String, port: Int?, offered: KnownHosts.Key?)

    init?(failure: SessionFailure, profile: ConnectionProfile) {
        let sshLines = failure.logTail.filter { $0.hasPrefix("[ssh] ") }
        if KnownHosts.refusedChangedKey(sshLines) {
            let tunnel = (failure.launchSelection?.actual ?? profile).tunnel
            self = .hostKey(host: tunnel.serverHost, port: tunnel.port, offered: KnownHosts.offeredKey(inStderr: sshLines))
            return
        }
        let engineLines = failure.logTail.filter { !$0.hasPrefix("[ssh] ") }
        if let change = RDPCertificateStore.change(inLog: engineLines) {
            self = .certificate(change)
            return
        }
        return nil
    }
}

struct HostIdentityChangeView: View {
    let change: HostIdentityChange
    /// Reconnects once with the device's settings, after the old record was removed.
    let onTrust: () -> Void

    @State private var recordedCertificate: String?
    @State private var recordedKeys: [KnownHosts.Key] = []
    @State private var isWorking = false
    @State private var error: String?

    var body: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 8) {
                Label(title, systemImage: "lock.trianglebadge.exclamationmark")
                    .font(.headline)
                    .foregroundStyle(SoleilTheme.warning)
                Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 10, verticalSpacing: 4) {
                    GridRow {
                        Text("记录的").foregroundStyle(SoleilTheme.secondaryText)
                        Text(recorded).font(SoleilTheme.monospaced).textSelection(.enabled)
                    }
                    GridRow {
                        Text("现在的").foregroundStyle(SoleilTheme.secondaryText)
                        Text(offered).font(SoleilTheme.monospaced).textSelection(.enabled)
                    }
                }
                Text(sameCertificate
                     ? "显示的证书指纹相同。请查看会话日志中的其他 TLS 错误并核对当前路线。"
                     : "如果最近重装过系统、换过证书或换了服务器，可以信任新的；否则可能有人在中间拦截，不要继续。")
                    .font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
                if let error {
                    Text(error).font(.caption).foregroundStyle(SoleilTheme.danger)
                }
                if !sameCertificate {
                    HStack {
                        Spacer()
                        Button("确认已更换，信任新的", action: trust)
                            .disabled(isWorking || loadingRecorded)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(4)
        }
        .task { await loadRecorded() }
    }

    private var title: String {
        switch change {
        case .certificate(let change):
            return "\(change.host):\(String(change.port)) 的 RDP 证书验证失败"
        case .hostKey(let host, let port, _): return "\(KnownHosts.name(host: host, port: port)) 的 SSH 主机密钥和记录的不一样"
        }
    }

    @State private var loadingRecorded = true

    private var sameCertificate: Bool {
        guard case let .certificate(change) = change, let recordedCertificate else { return false }
        return change.matchesRecorded(recordedCertificate)
    }

    private var recorded: String {
        switch change {
        case .certificate: return recordedCertificate ?? "（读不到记录）"
        case .hostKey:
            return recordedKeys.isEmpty ? "（读不到记录）"
                : recordedKeys.map { "\($0.type) \($0.fingerprint)" }.joined(separator: "\n")
        }
    }

    private var offered: String {
        switch change {
        case .certificate(let change): return change.fingerprint
        case .hostKey(_, _, let key): return key.map { "\($0.type) \($0.fingerprint)" } ?? "（ssh 没有给出）"
        }
    }

    private func loadRecorded() async {
        defer { loadingRecorded = false }
        switch change {
        case .certificate(let change):
            recordedCertificate = RDPCertificateStore.certificate(host: change.host, port: change.port)?.fingerprint
        case .hostKey(let host, let port, _):
            recordedKeys = await KnownHosts.keys(host: host, port: port)
        }
    }

    private func trust() {
        isWorking = true
        error = nil
        Task {
            defer { isWorking = false }
            do {
                switch change {
                case .certificate(let change):
                    try RDPCertificateStore.forget(host: change.host, port: change.port)
                case .hostKey(let host, let port, _):
                    try await KnownHosts.forget(host: host, port: port)
                }
            } catch {
                self.error = "没有删掉旧记录：\(error.localizedDescription)"
                return
            }
            onTrust()
        }
    }
}
