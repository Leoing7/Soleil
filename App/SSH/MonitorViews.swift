import Charts
import SoleilCore
import SwiftUI

/// SSH › 监控: an overview of the monitored hosts on the left, the chosen host in detail on the right.
struct MonitorPage: View {
    @Bindable var monitor: HostMonitorModel
    let containers: ContainersModel
    @AppStorage("monitorSelection") private var selection = ""
    @State private var diskUsage: DiskUsageRequest?
    @State private var showsPicker = false
    @State private var overviewPage = 0

    private var selected: String? {
        monitor.settings.hosts.contains(selection) ? selection : monitor.settings.hosts.first
    }

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: MainPage.monitor.title,
                       count: monitor.settings.hosts.isEmpty ? nil : "\(monitor.settings.hosts.count) 台") {
                Button { monitor.alertOffline.toggle() } label: {
                    Label("离线提醒", systemImage: monitor.alertOffline ? "bell.fill" : "bell.slash")
                        .foregroundStyle(monitor.alertOffline ? SoleilTheme.accent : SoleilTheme.secondaryText)
                        .contentTransition(.symbolEffect(.replace))
                }
                .buttonStyle(.card(.quiet))
                .help(monitor.alertOffline ? "离线提醒已开" : "离线提醒已关")
                .accessibilityValue(monitor.alertOffline ? "开" : "关")
                Button { showsPicker = true } label: { Label("选择主机", systemImage: "plus") }
                    .buttonStyle(.headerPrimary)
                    .help("选择要监控的主机")
            }
            if monitor.settings.hosts.isEmpty {
                ContentUnavailableView {
                    Label("还没有监控的主机", systemImage: MainPage.monitor.symbol)
                } actions: {
                    Button("选择主机…") { showsPicker = true }
                        .buttonStyle(.headerPrimary)
                }
            } else {
                HSplitView {
                    overview
                        .frame(minWidth: 250, idealWidth: 290, maxWidth: 420)
                    Group {
                        if let alias = selected {
                            HostMonitorDetail(monitor: monitor, containers: containers, alias: alias,
                                              showDiskUsage: { diskUsage = DiskUsageRequest(alias: alias, folder: $0) })
                                .id(alias)
                                .transition(.opacity)
                        }
                    }
                    .frame(minWidth: 420, maxWidth: .infinity, maxHeight: .infinity)
                    .animation(SoleilMotion.page, value: selected)
                }
            }
        }
        .navigationTitle(MainPage.monitor.title)
        .onAppear { monitor.pageVisible = true }
        .onDisappear { monitor.pageVisible = false }
        .sheet(item: $diskUsage) { request in
            DiskUsageSheet(monitor: monitor, request: request)
        }
        .sheet(isPresented: $showsPicker) {
            MonitorHostPicker(monitor: monitor)
        }
    }

    /// The watched hosts as card rows; drag one to reorder.
    private var overview: some View {
        let paging = Paging(total: monitor.settings.hosts.count, size: Paging.listSize, requested: overviewPage)
        let offset = paging.range.lowerBound
        return VStack(spacing: 0) {
        List {
            ForEach(Array(monitor.settings.hosts.page(paging)), id: \.self) { alias in
                MonitorOverviewRow(monitor: monitor, alias: alias, isSelected: alias == selected) { monitor.remove(alias) }
                    .onTapGesture { selection = alias }
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: SoleilTheme.gridPadding, bottom: 4, trailing: 8))
            }
            .onMove { from, to in
                monitor.move(from: IndexSet(from.map { $0 + offset }), to: to + offset)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .id(paging.page)
        PageBar(page: $overviewPage, paging: paging)
        }
    }
}

/// One host in the overview: badge, state, the main numbers as bars, ✕ on hover to stop
/// monitoring it.
private struct MonitorOverviewRow: View {
    let monitor: HostMonitorModel
    let alias: String
    let isSelected: Bool
    let remove: () -> Void
    @State private var hovering = false

    private var state: HostMonitorModel.HostState { monitor.states[alias] ?? .init() }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                MachineAvatar(host: alias, color: monitor.tool.meta(alias).avatarColor, size: 24)
                Text(alias).font(.body.weight(.semibold)).lineLimit(1)
                MonitorStateDot(state: state)
                Spacer(minLength: 4)
                Button(action: remove) { Image(systemName: "xmark") }
                    .buttonStyle(.card(.plain))
                    .help("不再监控 \(alias)")
                    .opacity(hovering ? 1 : 0)
                    .allowsHitTesting(hovering)
                    .accessibilityHidden(!hovering)
            }
            if let snapshot = state.snapshot {
                HStack(spacing: 10) {
                    MiniMeter(title: "CPU", fraction: state.cpu.map { $0 / 100 })
                    MiniMeter(title: "内存", fraction: MonitorFormat.memoryFraction(snapshot))
                    if !snapshot.gpus.isEmpty {
                        MiniMeter(title: "GPU", fraction: MonitorFormat.averageGPU(snapshot).map { $0 / 100 })
                    }
                }
                if !snapshot.gpus.isEmpty {
                    let idle = snapshot.gpus.filter { MonitorFormat.isIdle($0, snapshot: snapshot) }.count
                    Text("空闲 GPU \(idle) / \(snapshot.gpus.count)")
                        .font(.caption.weight(.medium).monospacedDigit())
                        .foregroundStyle(idle > 0 ? SoleilTheme.reachabilityOnline : SoleilTheme.secondaryText)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Capsule().fill((idle > 0 ? SoleilTheme.reachabilityOnline : Color.primary)
                            .opacity(idle > 0 ? 0.14 : 0.06)))
                        .contentTransition(.numericText())
                        .animation(SoleilMotion.hover, value: idle)
                }
            } else if let problem = state.problem {
                Text(problem).font(.caption).foregroundStyle(SoleilTheme.warning).lineLimit(2)
            } else {
                Text("正在读取…").font(.caption).foregroundStyle(SoleilTheme.secondaryText)
            }
        }
        .modifier(MachineCardChrome(isHovering: hovering, isSelected: isSelected, padding: 10))
        .onHover { hovering = $0 }
        .animation(SoleilMotion.hover, value: hovering)
        .animation(SoleilMotion.hover, value: isSelected)
        .contextMenu {
            Button("立即刷新") { monitor.wake(alias) }
            Divider()
            Button("不再监控", action: remove)
        }
    }
}

private struct MonitorStateDot: View {
    let state: HostMonitorModel.HostState
    var body: some View {
        Circle().fill(color).frame(width: 7, height: 7)
    }
    private var color: Color {
        if state.offline { return SoleilTheme.danger }
        if state.problem != nil { return SoleilTheme.warning }
        return state.snapshot == nil ? Color.secondary.opacity(0.4) : SoleilTheme.reachabilityOnline
    }
}

/// A label, a thin bar and the percentage, for the overview rows.
private struct MiniMeter: View {
    let title: String
    let fraction: Double?
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 3) {
                Text(title).foregroundStyle(SoleilTheme.secondaryText)
                Text(fraction.map { "\(Int(($0 * 100).rounded()))%" } ?? "–")
                    .monospacedDigit()
                    .contentTransition(.numericText())
            }
            .font(.caption2)
            .animation(.easeOut(duration: 0.3), value: fraction)
            MeterBar(fraction: fraction, height: 4)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// 选择主机: every host with a switch.
private struct MonitorHostPicker: View {
    let monitor: HostMonitorModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("监控的主机").font(.headline)
            PagedList(monitor.tool.records, id: \.alias) { record in
                Toggle(isOn: Binding(get: { monitor.isMonitored(record.alias) },
                                     set: { $0 ? monitor.add(record.alias) : monitor.remove(record.alias) })) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(record.alias)
                        Text(record.summary).font(.caption).foregroundStyle(SoleilTheme.secondaryText)
                    }
                }
                .toggleStyle(.checkbox)
            }
            HStack {
                Spacer()
                Button("完成") { dismiss() }.keyboardShortcut(.defaultAction)
            }
        }
        .padding()
        .frame(width: 380, height: 420)
    }
}

@MainActor
enum MonitorFormat {
    static func memoryFraction(_ snapshot: HostSnapshot) -> Double? {
        guard let total = snapshot.memoryTotal, let used = snapshot.memoryUsed, total > 0 else { return nil }
        return Double(used) / Double(total)
    }

    static func averageGPU(_ snapshot: HostSnapshot) -> Double? {
        let values = snapshot.gpus.compactMap(\.utilization)
        return values.isEmpty ? nil : values.reduce(0, +) / Double(values.count)
    }

    /// Nobody is computing on it: at most 5% busy and under 2 GiB of memory taken.
    static func isIdle(_ gpu: HostSnapshot.GPU, snapshot: HostSnapshot) -> Bool {
        guard let utilization = gpu.utilization, utilization <= 5 else { return false }
        return (gpu.memoryUsed ?? 0) < 2048
    }

    static func color(_ fraction: Double) -> Color { MeterBar.color(fraction) }

    static func bytes(_ value: Int64) -> String { ByteCountFormatter.string(fromByteCount: value, countStyle: .binary) }

    static func rate(_ value: Double?) -> String {
        guard let value else { return "–" }
        return ByteCountFormatter.string(fromByteCount: Int64(value), countStyle: .binary) + "/s"
    }

    static func percent(_ value: Double?) -> String { value.map { "\(Int($0.rounded()))%" } ?? "–" }

    static func duration(_ seconds: Int) -> String {
        let days = seconds / 86400, hours = seconds % 86400 / 3600, minutes = seconds % 3600 / 60
        if days > 0 { return "\(days) 天 \(hours) 小时" }
        if hours > 0 { return "\(hours) 小时 \(minutes) 分" }
        return "\(minutes) 分钟"
    }
}

struct DiskUsageRequest: Identifiable {
    let alias: String
    let folder: String
    var id: String { alias + "\u{0}" + folder }
}

/// The chosen host: trends, GPUs card by card, disks and the busiest processes.
private struct HostMonitorDetail: View {
    let monitor: HostMonitorModel
    let containers: ContainersModel
    let alias: String
    let showDiskUsage: (String) -> Void
    @State private var showsInfo = false

    private var state: HostMonitorModel.HostState { monitor.states[alias] ?? .init() }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                header
                if let snapshot = state.snapshot {
                    if let problem = state.problem {
                        Label(problem, systemImage: "exclamationmark.triangle").font(.callout)
                            .foregroundStyle(SoleilTheme.warning)
                    }
                    trends(snapshot)
                    if !snapshot.gpus.isEmpty { gpus(snapshot) }
                    disks(snapshot)
                    if !snapshot.processes.isEmpty { processes(snapshot) }
                } else if let problem = state.problem {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(problem).foregroundStyle(SoleilTheme.warning)
                        if state.needsLogin {
                            Button("登录") { monitor.login(alias) }
                        } else {
                            Button("重试") { monitor.wake(alias) }
                        }
                    }
                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 120)
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 10) {
            MachineAvatar(host: alias, color: monitor.tool.meta(alias).avatarColor, size: 28)
            Text(alias).font(.title2.weight(.semibold))
            MonitorStateDot(state: state)
            if let snapshot = state.snapshot {
                Text([snapshot.system == "Darwin" ? "macOS" : snapshot.system,
                      snapshot.uptime.map { "已运行 " + MonitorFormat.duration($0) }].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(Color.primary.opacity(0.07)))
                    .lineLimit(1)
            }
            Spacer()
            if state.sampling { ProgressView().controlSize(.small) }
            Button { monitor.wake(alias) } label: { Image(systemName: "arrow.clockwise") }
                .buttonStyle(.card(.plain))
                .help("立即刷新")
            Button { showsInfo = true } label: { Image(systemName: "info.circle") }
                .buttonStyle(.card(.plain))
                .help("系统信息")
                .disabled(state.snapshot == nil)
                .popover(isPresented: $showsInfo) { systemInfo.padding().frame(minWidth: 300) }
        }
    }

    private func trends(_ snapshot: HostSnapshot) -> some View {
        let history = state.history
        return LazyVGrid(columns: [GridItem(.adaptive(minimum: 160), spacing: 12)], spacing: 12) {
            TrendTile(title: "CPU", color: SoleilTheme.accent, value: MonitorFormat.percent(state.cpu),
                      detail: snapshot.load.isEmpty ? nil : "负载 " + snapshot.load.map { String(format: "%.2f", $0) }.joined(separator: " "),
                      points: history.compactMap { p in p.cpu.map { (p.time, $0) } }, maximum: 100)
            TrendTile(title: "内存", color: AvatarColor.indigo.color, value: MonitorFormat.percent(MonitorFormat.memoryFraction(snapshot).map { $0 * 100 }),
                      detail: snapshot.memoryUsed.flatMap { used in snapshot.memoryTotal.map { "\(MonitorFormat.bytes(used)) / \(MonitorFormat.bytes($0))" } },
                      points: history.compactMap { p in p.memory.map { (p.time, $0) } }, maximum: 100)
            if !snapshot.gpus.isEmpty {
                TrendTile(title: "GPU 平均", color: AvatarColor.emerald.color, value: MonitorFormat.percent(MonitorFormat.averageGPU(snapshot)),
                          detail: "\(snapshot.gpus.count) 张卡",
                          points: history.compactMap { p in p.gpu.map { (p.time, $0) } }, maximum: 100)
            }
            TrendTile(title: "网络", color: AvatarColor.jade.color, value: "↓ " + MonitorFormat.rate(state.receiveRate),
                      detail: "↑ " + MonitorFormat.rate(state.sendRate),
                      points: history.compactMap { p in p.received.map { (p.time, $0) } }, maximum: nil)
        }
    }

    private func gpus(_ snapshot: HostSnapshot) -> some View {
        MonitorSection(title: "GPU") {
            ForEach(snapshot.gpus) { gpu in
                GPURow(gpu: gpu, idle: MonitorFormat.isIdle(gpu, snapshot: snapshot),
                       users: users(of: gpu, snapshot: snapshot))
                if gpu.id != snapshot.gpus.last?.id { Divider() }
            }
        }
    }

    /// Who holds memory on a card, biggest first, with the container when there is one.
    private func users(of gpu: HostSnapshot.GPU, snapshot: HostSnapshot) -> [(name: String, memory: Double, detail: String)] {
        var byUser: [String: (memory: Double, commands: [String])] = [:]
        for process in snapshot.gpuProcesses where process.gpuUUID == gpu.uuid {
            let user = process.user.isEmpty ? "未知用户" : process.user
            var label = (process.command as NSString).lastPathComponent
            if let container = containers.name(alias: alias, shortID: process.container) ?? (process.container.isEmpty ? nil : process.container) {
                label = "\(container) · \(label)"
            }
            byUser[user, default: (0, [])].memory += process.memory ?? 0
            byUser[user, default: (0, [])].commands.append(label)
        }
        return byUser.map { (name: $0.key, memory: $0.value.memory, detail: $0.value.commands.joined(separator: "\n")) }
            .sorted { $0.memory > $1.memory }
    }

    private func disks(_ snapshot: HostSnapshot) -> some View {
        MonitorSection(title: "磁盘", trailing: snapshot.system == "Windows" ? nil : AnyView(
            Button { showDiskUsage("/") } label: { Label("磁盘占用", systemImage: "chart.pie") }
                .buttonStyle(.card(.quiet))
                .fixedSize()
                .help("磁盘占用"))) {
            if snapshot.disks.isEmpty {
                Text("没有读到磁盘").foregroundStyle(SoleilTheme.secondaryText)
            }
            ForEach(snapshot.disks) { disk in
                UsageBar(title: disk.mount, used: Double(disk.used), total: Double(disk.size),
                         text: "\(MonitorFormat.bytes(disk.used)) / \(MonitorFormat.bytes(disk.size))")
                    .contentShape(Rectangle())
                    .onTapGesture(count: 2) { if snapshot.system != "Windows" { showDiskUsage(disk.mount) } }
                    .help(snapshot.system == "Windows" ? "" : "双击查看磁盘占用")
            }
            if let total = snapshot.swapTotal, let used = snapshot.swapUsed, total > 0 {
                UsageBar(title: "交换", used: Double(used), total: Double(total),
                         text: "\(MonitorFormat.bytes(used)) / \(MonitorFormat.bytes(total))")
            }
        }
    }

    private func processes(_ snapshot: HostSnapshot) -> some View {
        MonitorSection(title: "进程") {
            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
                GridRow {
                    Text("CPU").gridColumnAlignment(.trailing)
                    Text("内存").gridColumnAlignment(.trailing)
                    Text("用户")
                    Text("命令")
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(SoleilTheme.secondaryText)
                ForEach(snapshot.processes.prefix(8)) { process in
                    GridRow {
                        Text(String(format: "%.1f%%", process.cpu)).monospacedDigit()
                        Text(MonitorFormat.bytes(process.memory)).monospacedDigit()
                        Text(process.user).foregroundStyle(SoleilTheme.secondaryText).lineLimit(1)
                        Text(process.command).lineLimit(1).truncationMode(.middle).help(process.command)
                    }
                    .font(.callout)
                }
            }
        }
    }

    private var systemInfo: some View {
        let snapshot = state.snapshot ?? HostSnapshot()
        return Grid(alignment: .leading, verticalSpacing: 6) {
            GridRow { Text("主机名").foregroundStyle(SoleilTheme.secondaryText); Text(snapshot.hostname).textSelection(.enabled) }
            GridRow { Text("系统").foregroundStyle(SoleilTheme.secondaryText); Text("\(snapshot.system) \(snapshot.kernel)").textSelection(.enabled) }
            GridRow { Text("处理器").foregroundStyle(SoleilTheme.secondaryText); Text(snapshot.cpuModel).textSelection(.enabled) }
            GridRow { Text("核心").foregroundStyle(SoleilTheme.secondaryText); Text(snapshot.cpuCount.map(String.init) ?? "–") }
            GridRow { Text("内存").foregroundStyle(SoleilTheme.secondaryText); Text(snapshot.memoryTotal.map(MonitorFormat.bytes) ?? "–") }
            GridRow { Text("运行时间").foregroundStyle(SoleilTheme.secondaryText); Text(snapshot.uptime.map(MonitorFormat.duration) ?? "–") }
            ForEach(snapshot.gpus) { gpu in
                GridRow { Text("GPU \(gpu.index)").foregroundStyle(SoleilTheme.secondaryText); Text(gpu.name).textSelection(.enabled) }
            }
        }
    }
}

/// The rounded panel behind tiles and groups, visible on light and dark windows.
private struct MonitorCardBackground: View {
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius, style: .continuous)
        shape.fill(SoleilTheme.cardBackground)
            .overlay(shape.strokeBorder(SoleilTheme.cardBorder, lineWidth: 1))
    }
}

/// A titled group on a rounded background.
private struct MonitorSection<Content: View>: View {
    let title: String
    var trailing: AnyView?
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(SoleilTheme.secondaryText)
                Spacer()
                trailing
            }
            content
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(MonitorCardBackground())
    }
}

/// A big number with its last few minutes drawn underneath, in the tile's own colour.
private struct TrendTile: View {
    let title: String
    let color: Color
    let value: String
    let detail: String?
    let points: [(Date, Double)]
    let maximum: Double?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                Circle().fill(color).frame(width: 6, height: 6)
                Text(title).font(.caption.weight(.semibold)).foregroundStyle(SoleilTheme.secondaryText)
            }
            Text(value)
                .font(.system(size: 24, weight: .bold).monospacedDigit())
                .lineLimit(1)
                .minimumScaleFactor(0.6)
                .contentTransition(.numericText())
                .animation(.easeOut(duration: 0.3), value: value)
            Text(detail ?? " ").font(.caption.monospacedDigit()).foregroundStyle(SoleilTheme.secondaryText).lineLimit(1)
            Sparkline(points: points, maximum: maximum, color: color).frame(height: 44)
        }
        .padding(12)
        .background(MonitorCardBackground())
    }
}

/// One card: busy and memory bars, temperature and power, and who is on it.
private struct GPURow: View {
    let gpu: HostSnapshot.GPU
    let idle: Bool
    let users: [(name: String, memory: Double, detail: String)]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text("GPU \(gpu.index)").font(.callout.weight(.semibold)).monospacedDigit()
                Text(gpu.name).foregroundStyle(SoleilTheme.secondaryText).lineLimit(1)
                if idle {
                    Text("空闲").font(.caption.weight(.semibold))
                        .padding(.horizontal, 6).padding(.vertical, 1)
                        .background(Capsule().fill(SoleilTheme.reachabilityOnline.opacity(0.14)))
                        .foregroundStyle(SoleilTheme.reachabilityOnline)
                }
                Spacer()
                Text([gpu.temperature.map { "\(Int($0))°C" }, gpu.power.map { "\(Int($0)) W" }].compactMap { $0 }
                        .joined(separator: " · "))
                    .font(.caption.monospacedDigit()).foregroundStyle(SoleilTheme.secondaryText)
            }
            HStack(spacing: 16) {
                UsageBar(title: "占用", used: gpu.utilization ?? 0, total: 100, text: MonitorFormat.percent(gpu.utilization))
                if let used = gpu.memoryUsed, let total = gpu.memoryTotal, total > 0 {
                    UsageBar(title: "显存", used: used, total: total,
                             text: String(format: "%.1f / %.1f GB", used / 1024, total / 1024))
                }
            }
            if !users.isEmpty {
                HStack(spacing: 6) {
                    ForEach(users, id: \.name) { user in
                        Label("\(user.name) \(String(format: "%.1f GB", user.memory / 1024))", systemImage: "person.fill")
                            .font(.caption.monospacedDigit())
                            .padding(.horizontal, 7).padding(.vertical, 2)
                            .background(Capsule().fill(Color.secondary.opacity(0.14)))
                            .help(user.detail)
                    }
                }
            }
        }
    }
}

struct UsageBar: View {
    let title: String
    let used: Double
    let total: Double
    let text: String

    var body: some View {
        let fraction = total > 0 ? min(max(used / total, 0), 1) : 0
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title).font(.caption).lineLimit(1).truncationMode(.middle)
                Spacer()
                Text(text).font(.caption.monospacedDigit()).foregroundStyle(SoleilTheme.secondaryText)
                    .contentTransition(.numericText())
                    .animation(.easeOut(duration: 0.3), value: text)
            }
            MeterBar(fraction: fraction)
        }
    }
}

/// A smooth line over a fill fading downwards; with a fixed maximum, a faint line at half of it.
struct Sparkline: View {
    let points: [(Date, Double)]
    let maximum: Double?
    var color: Color = SoleilTheme.accent

    var body: some View {
        let top = maximum ?? max(points.map(\.1).max() ?? 1, 1)
        Chart {
            if let maximum {
                RuleMark(y: .value("一半", maximum / 2))
                    .foregroundStyle(Color.primary.opacity(0.08))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
            }
            ForEach(points, id: \.0) { point in
                AreaMark(x: .value("时间", point.0), y: .value("值", point.1))
                    .foregroundStyle(LinearGradient(colors: [color.opacity(0.26), color.opacity(0)],
                                                    startPoint: .top, endPoint: .bottom))
                    .interpolationMethod(.monotone)
                LineMark(x: .value("时间", point.0), y: .value("值", point.1))
                    .foregroundStyle(color)
                    .lineStyle(StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round))
                    .interpolationMethod(.monotone)
            }
        }
        .chartXAxis(.hidden)
        .chartYAxis(.hidden)
        .chartYScale(domain: 0...top)
    }
}

struct DiskUsageSheet: View {
    let monitor: HostMonitorModel
    let request: DiskUsageRequest
    @Environment(\.dismiss) private var dismiss
    @State private var folder = ""
    @State private var entries: [DiskUsageScript.Entry] = []
    @State private var total: Int64?
    @State private var loading = false
    @State private var problem: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Button { open((folder as NSString).deletingLastPathComponent) } label: { Image(systemName: "chevron.up") }
                    .disabled(folder == "/" || folder.isEmpty || loading)
                    .help("上一级")
                Text(folder.isEmpty ? request.folder : folder).font(.headline).lineLimit(1).truncationMode(.middle)
                Spacer()
                if let total { Text(ByteCountFormatter.string(fromByteCount: total, countStyle: .binary)).monospacedDigit() }
                if loading { ProgressView().controlSize(.small) }
            }
            if let problem { Text(problem).foregroundStyle(SoleilTheme.warning) }
            PagedList(entries) { entry in
                HStack {
                    Image(systemName: "folder")
                    Text(entry.name).lineLimit(1)
                    Spacer()
                    if let total, total > 0 {
                        MeterBar(fraction: min(Double(entry.bytes) / Double(total), 1), height: 5).frame(width: 120)
                    }
                    Text(ByteCountFormatter.string(fromByteCount: entry.bytes, countStyle: .binary))
                        .monospacedDigit().frame(width: 80, alignment: .trailing)
                }
                .contentShape(Rectangle())
                .onTapGesture(count: 2) { open(entry.path) }
            }
            HStack {
                Spacer()
                Button("完成") { dismiss() }.keyboardShortcut(.defaultAction)
            }
        }
        .padding()
        .frame(width: 560, height: 520)
        .task { open(request.folder) }
    }

    private func open(_ path: String) {
        guard !loading else { return }
        loading = true
        problem = nil
        Task {
            let result = await monitor.diskUsage(request.alias, folder: path.isEmpty ? "/" : path)
            loading = false
            switch result {
            case .success(let value):
                folder = value.folder
                entries = value.entries
                total = value.total
            case .failure(let failure):
                problem = failure.message
            }
        }
    }
}
