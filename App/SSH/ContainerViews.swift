import AppKit
import SoleilCore
import SwiftUI

/// Docker / Podman per host: list, start / stop, logs, a shell inside, forwarding a port here.
@Observable @MainActor
final class ContainersModel {
    struct HostContainers {
        var list: ContainerList?
        var loading = false
        var problem: String?
        var updated: Date?
    }

    private(set) var hosts: [String: HostContainers] = [:]
    var alert: String?
    let tool: SSHToolModel
    let terminals: TerminalWorkspace
    let tunnels: SSHTunnelManager

    init(tool: SSHToolModel, terminals: TerminalWorkspace, tunnels: SSHTunnelManager) {
        self.tool = tool
        self.terminals = terminals
        self.tunnels = tunnels
    }

    func refresh(_ alias: String) {
        guard hosts[alias]?.loading != true else { return }
        hosts[alias, default: .init()].loading = true
        Task {
            do {
                let output = try await tool.connection(alias).run(ContainerScript.runner, input: Data(ContainerScript.list.utf8),
                                                                  timeout: .seconds(30), outputLimit: 4 << 20)
                if let list = ContainerScript.parse(String(decoding: output.stdout, as: UTF8.self)) {
                    hosts[alias, default: .init()].list = list
                    hosts[alias, default: .init()].problem = nil
                } else {
                    hosts[alias, default: .init()].problem = "读不懂容器列表（这台主机可能不是 Linux 或 macOS）"
                }
                hosts[alias, default: .init()].updated = Date()
            } catch {
                hosts[alias, default: .init()].problem = error.localizedDescription
            }
            hosts[alias, default: .init()].loading = false
        }
    }

    /// The container's name for a GPU process's short ID, from the last list.
    func name(alias: String, shortID: String) -> String? {
        guard shortID.count >= 12 else { return nil }
        return hosts[alias]?.list?.containers.first { $0.id.hasPrefix(shortID) }?.name
    }

    func perform(_ action: ContainerScript.Action, _ container: RemoteContainer, alias: String) {
        guard let script = ContainerScript.action(action, container: container.id) else { return }
        Task {
            do {
                let output = try await tool.connection(alias).run(ContainerScript.runner, input: Data(script.utf8),
                                                                  timeout: .seconds(60))
                ActivityRecorder.shared.record(.containers, host: alias, "\(action.title)容器", detail: container.name,
                                               ok: output.succeeded)
                if !output.succeeded {
                    let detail = output.stderr.joined(separator: " ")
                    alert = "\(action.title)“\(container.name)”没有成功" + (detail.isEmpty ? "。" : "：\(detail)")
                }
            } catch {
                alert = "\(action.title)“\(container.name)”没有成功：\(error.localizedDescription)"
            }
            refresh(alias)
        }
    }

    func logs(_ container: RemoteContainer, alias: String) async -> String {
        guard let script = ContainerScript.logs(container: container.id) else { return "" }
        do {
            let output = try await tool.connection(alias).run(ContainerScript.runner, input: Data(script.utf8),
                                                              timeout: .seconds(30), outputLimit: 4 << 20)
            return String(decoding: output.stdout, as: UTF8.self)
        } catch {
            return "读取日志失败：\(error.localizedDescription)"
        }
    }

    func openShell(_ container: RemoteContainer, alias: String, runtime: String) {
        guard let command = ContainerScript.execCommand(runtime: runtime, container: container.id) else { return }
        terminals.open(alias, command: command, title: "\(container.name) · \(alias)")
    }

    /// A `-L` tunnel from this Mac to the container's port: its published host port, else the
    /// container's own address. Uses the same local port number when it is free.
    func forward(_ port: RemoteContainer.Port, of container: RemoteContainer, alias: String) {
        let target: (String, Int)
        if let published = port.hostPort {
            target = ("127.0.0.1", published)
        } else if let address = container.addresses.first {
            target = (address, port.containerPort)
        } else {
            alert = "“\(container.name)”的 \(port.containerPort) 端口没有发布，也不知道容器地址。"
            return
        }
        if let existing = tunnels.tunnels.first(where: { $0.host == alias && $0.kind == .local
            && $0.targetHost == target.0 && $0.targetPort == target.1 }) {
            if !tunnels.status(existing.id).isActive { tunnels.start(existing.id) }
            alert = "已有转发：本机 \(existing.listenPort) → \(container.name):\(port.containerPort)"
            return
        }
        let used = Set(tunnels.tunnels.filter { !$0.kind.listensOnServer }.map(\.listenPort))
        let preferred = port.hostPort ?? port.containerPort
        let local = (!used.contains(preferred) && preferred >= 1024 && Self.isFree(preferred)) ? preferred
            : (FreeLocalPort.find() ?? 0)
        guard local > 0 else { alert = "找不到空闲的本机端口"; return }
        let tunnel = SSHTunnelDefinition(name: "\(container.name):\(port.containerPort)", host: alias, kind: .local,
                                         listenPort: local, targetHost: target.0, targetPort: target.1)
        tunnels.save(tunnel)
        tunnels.start(tunnel.id)
        alert = "已转发：本机 127.0.0.1:\(local) → \(container.name):\(port.containerPort)（在“隧道”里管理）"
    }

    static func isFree(_ port: Int) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        address.sin_port = UInt16(port).bigEndian
        return withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        } == 0
    }
}

struct ContainersPage: View {
    @Bindable var model: ContainersModel
    let monitor: HostMonitorModel
    @AppStorage("containersHost") private var alias = ""
    @State private var logs: ContainerLogRequest?
    @State private var pending: (ContainerScript.Action, RemoteContainer)?
    @State private var listPage = 0

    private var state: ContainersModel.HostContainers { model.hosts[alias] ?? .init() }

    private var countText: String? {
        guard let list = state.list, list.availability == .ready else { return nil }
        let running = list.containers.filter(\.isRunning).count
        return "\(running) 运行中 · \(list.containers.count - running) 已停止"
    }

    private var hasHost: Bool { !alias.isEmpty && model.tool.record(alias) != nil }

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: MainPage.containers.title, count: countText) {
                if state.loading && state.list != nil { ProgressView().controlSize(.small) }
                hostPicker
                Button { model.refresh(alias) } label: { Image(systemName: "arrow.clockwise") }
                .buttonStyle(.card(.quiet))
                .disabled(!hasHost || state.loading)
                .help("刷新")
            }
            if !hasHost {
                ContentUnavailableView("选择一台主机", systemImage: MainPage.containers.symbol)
            } else if let list = state.list, list.availability != .ready {
                ContentUnavailableView(list.availability == .none ? "没有安装 Docker 或 Podman" : "没有权限使用 \(list.runtime)",
                                       systemImage: MainPage.containers.symbol)
            } else if let list = state.list {
                if list.containers.isEmpty {
                    ContentUnavailableView("这台主机上没有容器", systemImage: MainPage.containers.symbol)
                } else {
                    containerList(list)
                }
            } else if let problem = state.problem {
                ContentUnavailableView {
                    Label("读不到容器", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(problem)
                } actions: {
                    Button("重试") { model.refresh(alias) }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle(MainPage.containers.title)
        .task(id: alias) { if !alias.isEmpty, model.tool.record(alias) != nil { model.refresh(alias) } }
        .sheet(item: $logs) { request in ContainerLogSheet(model: model, request: request) }
        .confirmationDialog(pendingTitle, isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } })) {
            Button(pending?.0.title ?? "", role: pending?.0 == .start ? nil : .destructive) {
                if let (action, container) = pending { model.perform(action, container, alias: alias) }
                pending = nil
            }
            Button("取消", role: .cancel) { pending = nil }
        }
        .alert("容器", isPresented: Binding(get: { model.alert != nil }, set: { if !$0 { model.alert = nil } })) {
            Button("好") { model.alert = nil }
        } message: {
            Text(model.alert ?? "")
        }
    }

    private var pendingTitle: String {
        guard let (action, container) = pending else { return "" }
        return "\(action.title)容器“\(container.name)”？"
    }

    /// GPU memory per container from the monitor's last reading, MiB.
    private func gpuMemory(_ container: RemoteContainer) -> Double? {
        guard let snapshot = monitor.states[alias]?.snapshot else { return nil }
        let total = snapshot.gpuProcesses.filter { !$0.container.isEmpty && container.id.hasPrefix($0.container) }
            .compactMap(\.memory).reduce(0, +)
        return total > 0 ? total : nil
    }

    /// The host the page shows, as a pill with its badge.
    private var hostPicker: some View {
        Menu {
            ForEach(model.tool.records, id: \.alias) { record in
                Button(record.alias) { alias = record.alias }
            }
        } label: {
            HStack(spacing: 6) {
                if hasHost {
                    MachineAvatar(host: alias, color: model.tool.meta(alias).avatarColor, size: 18)
                }
                Text(hasHost ? alias : "选择主机").lineLimit(1)
                Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(SoleilTheme.secondaryText)
                    .accessibilityHidden(true)
            }
        }
        .menuStyle(.button)
        .buttonStyle(.card(.quiet))
        .menuIndicator(.hidden)
        .fixedSize()
        .help("选择主机")
    }

    private func containerList(_ list: ContainerList) -> some View {
        // Running ones first, each group in the runtime's order (newest first).
        let all = list.containers.filter(\.isRunning) + list.containers.filter { !$0.isRunning }
        let paging = Paging(total: all.count, size: Paging.listSize, requested: listPage)
        let containers = Array(all.page(paging))
        return VStack(spacing: 0) {
            ScrollView {
                containerRows(containers, list: list)
            }
            .id(paging.page)
            PageBar(page: $listPage, paging: paging)
        }
    }

    private func containerRows(_ containers: [RemoteContainer], list: ContainerList) -> some View {
            LazyVStack(spacing: 0) {
                ForEach(Array(containers.enumerated()), id: \.element.id) { index, container in
                    if index > 0 {
                        Rectangle().fill(SoleilTheme.hairlineDivider).frame(height: 1).padding(.leading, 31)
                    }
                    ContainerRow(container: container, vram: gpuMemory(container),
                                 openShell: { model.openShell(container, alias: alias, runtime: list.runtime) },
                                 showLogs: { logs = ContainerLogRequest(alias: alias, container: container) },
                                 startOrStop: {
                                     if container.isRunning { pending = (.stop, container) }
                                     else { model.perform(.start, container, alias: alias) }
                                 },
                                 forward: { model.forward($0, of: container, alias: alias) },
                                 menu: { menu(container, runtime: list.runtime) })
                }
            }
            .modifier(SurfaceContainer())
            .padding(SoleilTheme.gridPadding)
            .padding(.top, -6)
    }

    @ViewBuilder
    private func menu(_ container: RemoteContainer, runtime: String) -> some View {
        if container.isRunning {
            Button("打开终端") { model.openShell(container, alias: alias, runtime: runtime) }
        }
        Button("查看日志") { logs = ContainerLogRequest(alias: alias, container: container) }
        if container.isRunning, !container.ports.isEmpty {
            Menu("转发端口到本机") {
                ForEach(container.ports.filter { $0.proto == "tcp" }, id: \.self) { port in
                    Button("\(port.containerPort)/tcp" + (port.hostPort.map { "（主机 \($0)）" } ?? "")) {
                        model.forward(port, of: container, alias: alias)
                    }
                }
            }
        }
        Divider()
        if container.isRunning {
            Button("重启…") { pending = (.restart, container) }
            Button("停止…") { pending = (.stop, container) }
        } else {
            Button("启动") { model.perform(.start, container, alias: alias) }
        }
        Divider()
        Button("复制 ID") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(container.id, forType: .string)
        }
    }
}

/// One container: state, name and image, ports (a click forwards a TCP port here), GPU memory,
/// and its resident actions.
private struct ContainerRow<Menu: View>: View {
    let container: RemoteContainer
    let vram: Double?
    let openShell: () -> Void
    let showLogs: () -> Void
    let startOrStop: () -> Void
    let forward: (RemoteContainer.Port) -> Void
    @ViewBuilder let menu: () -> Menu
    @State private var hovering = false

    var body: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(container.isRunning ? SoleilTheme.reachabilityOnline : Color.secondary.opacity(0.4))
                .frame(width: 7, height: 7)
                .accessibilityLabel(container.isRunning ? "运行中" : "已停止")
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text(container.name).font(.body.weight(.semibold)).lineLimit(1)
                    Text(container.status).font(.caption).foregroundStyle(SoleilTheme.secondaryText).lineLimit(1)
                }
                HStack(spacing: 6) {
                    Text(Self.shortImage(container.image))
                        .font(SoleilTheme.address)
                        .foregroundStyle(SoleilTheme.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(container.image)
                    ForEach(container.ports, id: \.self) { port in
                        portTag(port)
                    }
                    if let vram {
                        Text(String(format: "显存 %.1f GB", vram / 1024))
                            .font(.caption2.weight(.medium).monospacedDigit())
                            .foregroundStyle(AvatarColor.emerald.color)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(AvatarColor.emerald.color.opacity(0.14)))
                            .fixedSize()
                    }
                }
            }
            .layoutPriority(1)
            Spacer(minLength: 8)
            HStack(spacing: 4) {
                if container.isRunning {
                    Button(action: openShell) { Image(systemName: "terminal") }
                        .buttonStyle(.card(.quiet))
                        .help("打开终端")
                        .accessibilityLabel("打开终端")
                }
                Button(action: showLogs) { Image(systemName: "doc.text") }
                    .buttonStyle(.card(.quiet))
                    .help("查看日志")
                    .accessibilityLabel("查看日志")
                Button(action: startOrStop) { Image(systemName: container.isRunning ? "stop.fill" : "play.fill") }
                    .buttonStyle(.card(.quiet))
                    .help(container.isRunning ? "停止…" : "启动")
                    .accessibilityLabel(container.isRunning ? "停止" : "启动")
                MoreMenuButton(name: container.name, menu: menu)
                    .opacity(hovering ? 1 : 0)
                    .allowsHitTesting(hovering)
                    .accessibilityHidden(!hovering)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Color.primary.opacity(hovering ? 0.035 : 0))
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .animation(SoleilMotion.hover, value: hovering)
        .contextMenu { menu() }
    }

    /// "8080→80/tcp"; a running container's TCP port forwards here on a click.
    @ViewBuilder
    private func portTag(_ port: RemoteContainer.Port) -> some View {
        let text = (port.hostPort.map { "\($0)→" } ?? "") + "\(port.containerPort)/\(port.proto)"
        let tag = Text(text)
            .font(.system(.caption2, design: .monospaced).weight(.medium))
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Capsule().fill(Color.primary.opacity(0.07)))
            .fixedSize()
        if container.isRunning, port.proto == "tcp" {
            Button { forward(port) } label: { tag }
                .buttonStyle(.plain)
                .help("转发到本机")
        } else {
            tag.foregroundStyle(SoleilTheme.secondaryText)
        }
    }

    /// "nvcr.io/nvidia/pytorch:24.01-py3" → "pytorch:24.01-py3"; a bare digest is shortened.
    static func shortImage(_ image: String) -> String {
        if image.hasPrefix("sha256:") { return String(image.prefix(19)) }
        let last = image.split(separator: "/").last.map(String.init) ?? image
        return last.isEmpty ? image : last
    }
}

struct ContainerLogRequest: Identifiable {
    let alias: String
    let container: RemoteContainer
    var id: String { alias + container.id }
}

struct ContainerLogSheet: View {
    let model: ContainersModel
    let request: ContainerLogRequest
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var loading = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("\(request.container.name) 的日志").font(.headline)
                Spacer()
                if loading { ProgressView().controlSize(.small) }
                Button { load() } label: { Label("刷新", systemImage: "arrow.clockwise") }
                    .buttonStyle(.card(.quiet))
                    .disabled(loading)
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                } label: { Label("复制", systemImage: "doc.on.doc") }
                    .buttonStyle(.card(.quiet))
                    .disabled(text.isEmpty)
            }
            ScrollView {
                Text(text.isEmpty ? (loading ? "" : "没有日志") : text)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Color.white.opacity(0.86))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
            }
            .defaultScrollAnchor(.bottom)
            .background(SoleilTheme.codeBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .environment(\.colorScheme, .dark)
            HStack {
                Spacer()
                Button("完成") { dismiss() }.keyboardShortcut(.defaultAction)
            }
        }
        .padding()
        .frame(width: 760, height: 520)
        .task { load() }
    }

    private func load() {
        loading = true
        Task {
            text = await model.logs(request.container, alias: request.alias)
            loading = false
        }
    }
}
