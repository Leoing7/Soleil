import SoleilCore
import SwiftUI

struct WakeSection: View {
    @Binding var options: WakeOptions
    let host: String
    let port: Int
    /// Shown in red under the MAC address.
    var macIssues: [ValidationIssue] = []
    /// The broadcast address and port problems, shown under 高级 (which then stays open).
    var advancedIssues: [ValidationIssue] = []
    /// The section is a fold-out on the 连接 page.
    var fold: FoldState = .open
    @State private var showsAdvanced = false

    @State private var portText: String
    @State private var lookup: Task<Void, Never>?
    @State private var lookupMessage: String?
    @State private var networkDenied = false

    init(options: Binding<WakeOptions>, host: String, port: Int, macIssues: [ValidationIssue] = [],
         advancedIssues: [ValidationIssue] = [], fold: FoldState = .open) {
        _options = options
        self.host = host
        self.port = port
        self.macIssues = macIssues
        self.advancedIssues = advancedIssues
        self.fold = fold
        _portText = State(initialValue: String(options.wrappedValue.port))
    }

    private var summary: String {
        guard let mac = options.macAddress else { return options.mac.isEmpty ? "未设置" : "MAC 地址有误" }
        return mac.description + (options.wakeBeforeConnect ? " · 连接前自动唤醒" : "")
    }

    var body: some View {
        FoldedSection("网络唤醒", summary: summary, fold: fold) {
            LabeledContent("MAC 地址") {
                HStack {
                    TextField("MAC 地址", text: $options.mac, prompt: Text("aa:bb:cc:dd:ee:ff"))
                        .labelsHidden()
                    Button(lookup == nil ? "从局域网读取" : "正在读取…", action: lookupMAC)
                        .fixedSize()
                        .disabled(lookup != nil || !(1...65535).contains(port) || !ARPTable.canLookup(host: host))
                        .help("仅支持同一局域网内的 IPv4 主机")
                }
            }
            FieldIssue(issues: macIssues)
            if let lookupMessage {
                Label(lookupMessage, systemImage: "exclamationmark.circle")
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.danger)
            }
            if networkDenied {
                Button("打开系统设置", action: LocalNetworkPrivacy.openSettings)
            }
            Toggle("连接前自动唤醒", isOn: $options.wakeBeforeConnect)
                .help("在远程 Mac 的“能耗”设置中开启“唤醒以供网络访问”")
            Stepper("等待开机最长 \(options.waitSeconds) 秒", value: $options.waitSeconds, in: WakeOptions.waitRange)
                .disabled(!options.wakeBeforeConnect)

            DisclosureGroup("高级", isExpanded: Binding(get: { showsAdvanced || !advancedIssues.isEmpty },
                                                       set: { showsAdvanced = $0 })) {
                TextField("广播地址", text: $options.broadcast, prompt: Text(WakeOptions.defaultBroadcast))
                TextField("UDP 端口", text: $portText)
                    .onChange(of: portText) { options.port = Int(portText) ?? 0 }
                FieldIssue(issues: advancedIssues)
            }
        }
        .onChange(of: host, stopLookup)
        .onChange(of: port, stopLookup)
        .onDisappear(perform: stopLookup)
    }

    private func lookupMAC() {
        lookupMessage = nil
        networkDenied = false
        let originalMAC = options.mac
        lookup = Task {
            defer { if !Task.isCancelled { lookup = nil } }
            do {
                let mac = try await ARPTable.mac(for: host, port: port)
                guard !Task.isCancelled, options.mac == originalMAC else { return }
                if let mac {
                    options.mac = mac.description
                } else if #available(macOS 27, *) {
                    lookupMessage = "未读取到 MAC 地址。macOS 可能限制读取局域网设备的 MAC 地址，请手动填写。"
                } else {
                    lookupMessage = "未读取到 MAC 地址。请确认设备已开启并连接到同一局域网，或手动填写。"
                }
            } catch {
                guard !Task.isCancelled else { return }
                lookupMessage = error.localizedDescription
                networkDenied = (error as? WakeError) == .localNetworkDenied
            }
        }
    }

    private func stopLookup() {
        lookup?.cancel()
        lookup = nil
        lookupMessage = nil
        networkDenied = false
    }
}
