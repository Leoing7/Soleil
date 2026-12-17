import SoleilCore
import SwiftUI

struct RouteEditorSection: View {
    @Binding var profile: ConnectionProfile
    /// A new device shows "please fill in" only in the footer.
    var isNew = false
    @State private var tests: [UUID: Test] = [:]
    @Environment(SSHTunnelManager.self) private var toolTunnels: SSHTunnelManager?

    /// SSH tool `-L` tunnels a route can go through.
    private var localTunnels: [SSHTunnelDefinition] {
        (toolTunnels?.tunnels ?? []).filter { $0.kind == .local }
    }

    private var issues: EditorIssues { EditorIssues(all: profile.validationIssues(), isNew: isNew) }

    private struct Test {
        let target: ReachabilityTarget
        var result: ProbeResult?
    }

    var body: some View {
        Section {
            if profile.routes.isEmpty {
                legacyRoute
            } else {
                Picker("选路", selection: $profile.preferredRouteID) {
                    Text("自动").tag(UUID?.none)
                    ForEach(profile.routes.filter(\.enabled)) { route in
                        Text(route.name.isEmpty ? route.mode.title : route.name).tag(Optional(route.id))
                    }
                }
                .help("按列表顺序选择可达的路线")
                ForEach($profile.routes) { $route in
                    routeFields($route)
                }
            }
            Button("添加路线", systemImage: "plus") {
                if profile.routes.isEmpty { profile.routes = profile.effectiveRoutes }
                profile.routes.append(Route(name: "路线 \(profile.routes.count + 1)"))
            }
        } header: {
            Text("路线")
        }
        .onChange(of: profile.routes) { _, routes in
            if let fixed = profile.preferredRouteID, !routes.contains(where: { $0.id == fixed && $0.enabled }) {
                profile.preferredRouteID = nil
            }
        }
    }

    private var legacyRoute: some View {
        let route = profile.effectiveRoutes[0]
        return VStack(alignment: .leading) {
            HStack {
                Text(route.mode.title)
                Spacer()
                testButton(route)
            }
            TextField(profile.tunnel.enabled ? "RDP 主机" : "主机", text: $profile.host,
                      prompt: Text(profile.tunnel.enabled ? "例如 localhost" : "IP 地址或主机名"))
            FieldIssue(issues: issues.host)
            TextField("端口", value: $profile.port, format: .number.grouping(.never))
            FieldIssue(issues: issues.port)
        }
    }

    private func routeFields(_ route: Binding<Route>) -> some View {
        let value = route.wrappedValue
        return VStack(alignment: .leading) {
            HStack {
                Image(systemName: "line.3.horizontal")
                    .accessibilityLabel("拖动调整顺序")
                    .draggable(value.id.uuidString)
                    .help("拖动路线名称调整顺序")
                TextField("路线名称", text: route.name, prompt: Text("例如 局域网"))
                Toggle("启用", isOn: route.enabled)
                Button("移除路线", systemImage: "minus.circle") {
                    if profile.routes.count == 1 {
                        profile.host = value.host
                        profile.port = value.port
                        profile.tunnel.enabled = value.mode == .sshTunnel
                    }
                    profile.routes.removeAll { $0.id == value.id }
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
            }
            .dropDestination(for: String.self) { ids, _ in
                guard let text = ids.first, let id = UUID(uuidString: text), id != value.id,
                      let source = profile.routes.firstIndex(where: { $0.id == id }),
                      let destination = profile.routes.firstIndex(where: { $0.id == value.id }) else { return false }
                profile.routes.move(fromOffsets: IndexSet(integer: source), toOffset: source < destination ? destination + 1 : destination)
                return true
            }
            if !localTunnels.isEmpty || value.toolTunnel != nil {
                Picker("经 SSH 隧道", selection: Binding(
                    get: { value.toolTunnel },
                    set: { id in
                        route.wrappedValue.toolTunnel = id
                        if let id, let tunnel = localTunnels.first(where: { $0.id == id }) {
                            route.wrappedValue.mode = .direct
                            route.wrappedValue.host = SSHTunnelDefinition.isWildcardBind(tunnel.bindAddress)
                                ? "127.0.0.1" : tunnel.bindAddress
                            route.wrappedValue.port = tunnel.listenPort
                        }
                    })) {
                    Text("不使用").tag(UUID?.none)
                    ForEach(localTunnels) { tunnel in
                        Text("\(tunnel.displayName) · \(tunnel.host)").tag(Optional(tunnel.id))
                    }
                    if let id = value.toolTunnel, !localTunnels.contains(where: { $0.id == id }) {
                        Text("已删除的隧道").tag(Optional(id))
                    }
                }
            }
            if value.toolTunnel == nil {
                Picker("方式", selection: route.mode) {
                    ForEach(Route.Mode.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                TextField(value.mode == .sshTunnel ? "RDP 主机" : "主机", text: route.host,
                          prompt: Text(value.mode == .sshTunnel ? "从 SSH 服务器访问的地址" : "IP 地址或主机名"))
                FieldIssue(issues: issues.routeAddress(value))
                TextField("端口", value: route.port, format: .number.grouping(.never))
                FieldIssue(issues: issues.routePort(value))
            } else {
                LabeledContent("本机地址", value: SSHTunnelDefinition.hostPortText(value.host, value.port))
            }
            Picker("编码", selection: route.quality.codec) {
                Text("沿用设备设置").tag(DisplayOptions.Codec?.none)
                ForEach(DisplayOptions.Codec.allCases, id: \.self) { Text($0.title).tag(Optional($0)) }
            }
            Picker("网络类型", selection: route.quality.network) {
                Text("沿用设备设置").tag(ExperienceOptions.NetworkType?.none)
                ForEach(ExperienceOptions.NetworkType.allCases, id: \.self) { Text($0.title).tag(Optional($0)) }
            }
            HStack {
                Spacer()
                testButton(value)
            }
        }
    }

    private func testButton(_ route: Route) -> some View {
        let target = ReachabilityTarget.forProfile(route.applying(to: profile))
        let result = tests[route.id].flatMap { $0.target == target ? $0 : nil }
        return HStack {
            if target == .viaJumpHost {
                Text("经跳板机，未检测")
                    .foregroundStyle(SoleilTheme.secondaryText)
            } else if let result {
                Text(testTitle(result.result, target: target))
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            Button("测试") {
                guard target.tcpEndpoint != nil else { return }
                tests[route.id] = Test(target: target)
                Task {
                    let result = await target.probe(timeout: .seconds(2)) ?? .otherError
                    guard tests[route.id]?.target == target else { return }
                    tests[route.id] = Test(target: target, result: result)
                }
            }
            .buttonStyle(.borderless)
            .disabled(target.tcpEndpoint == nil || target.tcpEndpoint?.host.isEmpty == true
                      || !(1...65535).contains(target.tcpEndpoint?.port ?? 0)
                      || (result != nil && result?.result == nil))
        }
    }

    private func testTitle(_ result: ProbeResult?, target: ReachabilityTarget) -> String {
        let isRDP = if case .rdp = target { true } else { false }
        switch result {
        case .reachable(let latency):
            // An SSH route's latency is the SSH server's, not the remote desktop's.
            return isRDP ? "远程桌面应答 · \(latency) ms" : "SSH 可达"
        case .refused where isRDP: return "拒绝连接或没有远程桌面应答"
        case .localNetworkDenied: return "没有本地网络权限"
        case .hostNotFound: return "找不到主机"
        case .refused: return "端口拒绝连接"
        case .timedOut: return "检测超时"
        case .cancelled, .otherError: return "检测失败"
        case nil: return "正在检测…"
        }
    }
}
