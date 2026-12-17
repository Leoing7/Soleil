import AppKit
import SoleilCore
import SwiftUI

@MainActor
enum LocalNetworkPrivacy {
    static func openSettings() {
        let localNetwork = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork")!
        if !NSWorkspace.shared.open(localNetwork) {
            let privacy = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy")!
            NSWorkspace.shared.open(privacy)
        }
    }
}

/// Binds monitoring to the library window, including minimization and Spaces.
struct ReachabilityWindowObserver: NSViewRepresentable {
    let monitor: ReachabilityMonitor

    func makeNSView(context: Context) -> NSView { WindowObserverView(monitor: monitor) }
    func updateNSView(_ nsView: NSView, context: Context) {}

    private final class WindowObserverView: NSView {
        private let monitor: ReachabilityMonitor

        init(monitor: ReachabilityMonitor) {
            self.monitor = monitor
            super.init(frame: .zero)
        }

        required init?(coder: NSCoder) { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            let center = NotificationCenter.default
            center.removeObserver(self)
            if let window {
                for name in [NSWindow.didChangeOcclusionStateNotification, NSWindow.didMiniaturizeNotification,
                             NSWindow.didDeminiaturizeNotification] {
                    center.addObserver(self, selector: #selector(visibilityChanged), name: name, object: window)
                }
                center.addObserver(self, selector: #selector(windowWillClose), name: NSWindow.willCloseNotification,
                                   object: window)
                for name in [NSApplication.didBecomeActiveNotification, NSApplication.didResignActiveNotification,
                             NSApplication.didHideNotification, NSApplication.didUnhideNotification] {
                    center.addObserver(self, selector: #selector(visibilityChanged), name: name, object: NSApp)
                }
            }
            // AppKit can attach this view while SwiftUI is still updating it.
            Task { [weak self] in
                guard let self else { return }
                self.monitor.trackWindow(self.window)
            }
        }

        @objc private func visibilityChanged(_ notification: Notification) {
            monitor.trackWindow(window)
        }

        @objc private func windowWillClose(_ notification: Notification) {
            monitor.trackWindow(nil)
        }
    }
}

struct DeviceReachabilityDot: View {
    let reachability: DeviceReachability

    var body: some View {
        Circle()
            .fill(color ?? .clear)
            .overlay {
                Circle().strokeBorder(color == nil ? SoleilTheme.reachabilityOffline : SoleilTheme.cardBackground,
                                      lineWidth: SoleilTheme.reachabilityDotBorder)
            }
            .frame(width: SoleilTheme.reachabilityDotSize, height: SoleilTheme.reachabilityDotSize)
            .help(reachability.helpText)
            .accessibilityHidden(true)
    }

    private var color: Color? {
        if reachability.remoteDesktopNotResponding { return SoleilTheme.warning }
        switch reachability.state {
        case .connected, .measured(.reachable, at: _): return SoleilTheme.reachabilityOnline
        case .measured(.localNetworkDenied, at: _), .measured(.cancelled, at: _), .unchecked, .checking: return nil
        case .measured: return SoleilTheme.reachabilityOffline
        }
    }
}

/// A device's reachability as text; a green dot only while it is online. Never on the badge.
struct DeviceReachabilityLabel: View {
    let reachability: DeviceReachability

    var body: some View {
        Group {
            if reachability.remoteDesktopNotResponding {
                Text(reachability.title).foregroundStyle(SoleilTheme.warning)
            } else if reachability.appearsOnline {
                HStack(spacing: 4) {
                    Circle().fill(SoleilTheme.reachabilityOnline).frame(width: 6, height: 6)
                    Text(reachability.title)
                }
                .foregroundStyle(SoleilTheme.reachabilityOnline)
            } else {
                Text(reachability.title)
            }
        }
        .fixedSize(horizontal: true, vertical: false)
        .help(reachability.helpText)
    }
}

struct LocalNetworkDeniedBanner: View {
    var body: some View {
        HStack {
            Label("没有本地网络权限", systemImage: "exclamationmark.triangle")
            Spacer()
            Button("打开系统设置", action: LocalNetworkPrivacy.openSettings)
                .help("隐私与安全性 → 本地网络 → Soleil")
        }
        .font(.callout)
        .padding(.horizontal, SoleilTheme.gridPadding)
        .padding(.vertical, SoleilTheme.reachabilityBannerPadding)
        .background(SoleilTheme.warning.opacity(0.15))
    }
}

extension DeviceReachability {
    var title: String {
        if remoteDesktopNotResponding { return "远程桌面服务没有响应" }
        switch state {
        case .unchecked: return target == .viaJumpHost ? "经跳板机，未检测" : "未检测"
        case .measured(.cancelled, at: _): return "未检测"
        case .checking: return "正在检测…"
        case .connected: return "已连接"
        case .measured(.reachable(let latency), at: _):
            // The SSH server's latency says nothing about the machine behind it.
            if case .ssh = target { return "SSH 可达" }
            return "在线 · \(latency) ms"
        case .measured(.localNetworkDenied, at: _): return "没有本地网络权限"
        case .measured:
            if case .ssh = target { return "SSH 不可达" }
            return "离线"
        }
    }

    var helpText: String {
        if remoteDesktopNotResponding {
            return "SSH 可连接，远程桌面端口没有响应"
        }
        if state == .connected || target == .viaJumpHost { return title }
        guard let endpoint = target.tcpEndpoint else { return title }
        let scheme = if case .ssh = target { "SSH" } else { "RDP" }
        let host = endpoint.host.contains(":") && !endpoint.host.hasPrefix("[") ? "[\(endpoint.host)]" : endpoint.host
        let address = "\(scheme) \(host):\(endpoint.port)"
        let explanation = switch latestResult {
        case .reachable(let latency) where scheme == "RDP": "远程桌面应答 \(latency) ms"
        case .reachable(let latency): "SSH 入口可达（\(latency) ms），远程桌面连接后才能确认"
        case .refused where scheme == "RDP": "连接被拒绝或没有远程桌面应答"
        case .refused: "连接被拒绝"
        case .timedOut: "检测超时"
        case .hostNotFound: "找不到主机"
        case .otherError: "检测失败"
        default: title
        }
        if let checkedAt {
            let time = checkedAt.formatted(.relative(presentation: .named).locale(Locale(identifier: "zh-Hans")))
            return "\(address) · \(explanation) · 检测时间 \(time)"
        }
        return "\(address) · \(explanation)"
    }
}
