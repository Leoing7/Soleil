import AppKit
import SoleilCore
import SwiftUI

enum PerformanceDestination: Codable, Hashable {
    case session(profileID: UUID, sessionID: UUID)
    case history(profileID: UUID)
}

struct MonitorDiagnosticsContext: Identifiable {
    let session: MetricsSessionReference
    let summary: MetricsSessionSummary?
    let records: [MetricsRecord]
    let range: ClosedRange<Date>
    let logURL: URL?
    var id: UUID { session.id }
}

struct PerformanceMonitorView: View {
    let profileID: UUID
    let sessionID: UUID
    let profileName: String
    let coordinator: SessionCoordinator
    let hud: PerformanceHUD
    var diagnostics: ((MonitorDiagnosticsContext) -> AnyView)?
    var exportDiagnostics: ((MonitorDiagnosticsContext) -> Void)?

    @Environment(\.openWindow) private var openWindow
    @State private var archive: [MetricsRecord] = []
    @State private var archiveComplete = false
    @State private var archiveRevision = UUID()
    @State private var records: [MetricsRecord] = []
    @State private var timeline = PerformanceTimeline()
    @State private var summary: MetricsSessionSummary?
    @State private var logURL: URL?
    @State private var range: TimeRange = .five
    @State private var pausedAt: Date?
    @State private var hoveredAt: Date?
    @State private var pinnedAt: Date?
    @State private var playing = false
    @State private var stackBandwidth = false
    @State private var loaded = false
    @State private var channelVolumes: [PerformanceTimeline.ChannelVolume] = []

    private enum TimeRange: String, CaseIterable, Identifiable {
        case one = "1 分钟", five = "5 分钟", fifteen = "15 分钟", sixty = "60 分钟", entire = "整个会话"

        var id: Self { self }
        var seconds: TimeInterval? {
            switch self {
            case .one: 60
            case .five: 300
            case .fifteen: 900
            case .sixty: 3_600
            case .entire: nil
            }
        }
    }

    private struct ArchiveRequest: Equatable {
        let oldestLiveRecord: Date?
        let ended: Bool
    }

    private struct TimelineRequest: Equatable {
        let archive: UUID
        let liveRecordCount: Int
        let newestLiveRecord: Date?
    }

    private struct ChannelVolumeRequest: Equatable {
        let range: ClosedRange<Date>
        let count: Int
        let latest: Date?
    }

    private var snapshot: SessionMetricsSnapshot? {
        let current = coordinator.metrics.snapshot(for: profileID)
        return current?.session.id == sessionID ? current : nil
    }

    private var reference: MetricsSessionReference? { snapshot?.session ?? summary?.session }
    private var isLive: Bool { snapshot.map { $0.endedAt == nil } ?? false }
    private var start: Date { reference?.startedAt ?? records.first?.time ?? .distantPast }
    private var end: Date { summary?.endedAt ?? snapshot?.endedAt ?? records.last?.time ?? start }
    private var chartRange: ClosedRange<Date> {
        let latest = max(start, pausedAt ?? end)
        let anchor = isLive || range == .entire ? latest : (pinnedAt ?? latest)
        let upper = max(start.addingTimeInterval(1), anchor)
        let lower = max(start, range.seconds.map { upper.addingTimeInterval(-$0) } ?? start)
        return lower...upper
    }
    private var selection: Date? { hoveredAt ?? pinnedAt }
    private var selectedSample: PerformanceMeasurement? {
        selection.flatMap { timeline.measurement(nearest: $0) }
            ?? timeline.measurements(in: chartRange).last
    }

    var body: some View {
        Group {
            if reference != nil {
                monitor
            } else if loaded {
                ContentUnavailableView("没有可回放的性能记录", systemImage: "clock.arrow.circlepath")
            } else {
                ProgressView("正在读取会话…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle("\(profileName) · 性能监视器")
        .focusedSceneValue(\.performanceProfileID, profileID)
        .frame(minWidth: SoleilTheme.monitorMinimumSize.width, minHeight: SoleilTheme.monitorMinimumSize.height)
        .onAppear { if !isLive { range = .entire } }
        .task(id: ArchiveRequest(oldestLiveRecord: snapshot?.recentRecords.first?.time, ended: !isLive)) {
            await loadArchive()
        }
        .task(id: TimelineRequest(archive: archiveRevision, liveRecordCount: snapshot?.recentRecords.count ?? 0,
                                  newestLiveRecord: snapshot?.recentRecords.last?.time)) {
            await prepareTimeline()
        }
        .task(id: playing) { if playing { await play() } }
        .onChange(of: ChannelVolumeRequest(range: chartRange, count: timeline.measurements.count,
                                           latest: timeline.measurements.last?.sample.time), initial: true) { _, _ in
            channelVolumes = PerformanceTimeline.channels(in: timeline.measurements(in: chartRange))
        }
    }

    private var monitor: some View {
        VStack(spacing: 0) {
            controls.padding(SoleilTheme.monitorSpacing)
            Divider()
            ScrollView {
                // Not lazy: rebuilding charts as they scroll in made scrolling stutter.
                VStack(alignment: .leading, spacing: SoleilTheme.monitorSpacing) {
                    if reference?.troubleshooting == true {
                        Label("排查模式", systemImage: "stethoscope")
                            .foregroundStyle(SoleilTheme.warning)
                            .accessibilityAddTraits(.isHeader)
                    }
                    measurementHeader
                    if let alignment, alignment.needsCorrection {
                        alignmentNotice(alignment)
                    }
                    PerformanceGraphSections(
                        timeline: timeline, range: chartRange, selection: selection,
                        stackBandwidth: stackBandwidth, tunnel: reference?.route != .direct, onHover: updateHover)
                    HStack(alignment: .top, spacing: SoleilTheme.monitorSpacing) {
                        channelTable
                        eventTimeline
                    }
                    if let diagnostics, let context = diagnosticsContext {
                        diagnostics(context)
                    }
                }
                .padding(SoleilTheme.monitorSpacing)
            }
        }
    }

    /// One fixed-size row, so nothing in it moves or resizes while the charts below update.
    private var controls: some View {
        VStack(alignment: .leading, spacing: SoleilTheme.monitorCompactSpacing) {
            HStack(spacing: SoleilTheme.monitorCompactSpacing) {
                Text("时间范围")
                Picker("时间范围", selection: $range) {
                    ForEach(TimeRange.allCases) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .fixedSize()
                Spacer(minLength: SoleilTheme.monitorSpacing)
                if isLive {
                    Button(pausedAt == nil ? "暂停显示" : "继续显示",
                           systemImage: pausedAt == nil ? "pause" : "play", action: togglePause)
                        .fixedSize()
                    Button("添加标记", systemImage: "flag") { coordinator.metrics.record(.marker, for: profileID) }
                        .fixedSize()
                    Button(hud.isVisible(for: profileID) ? "隐藏悬浮窗" : "显示悬浮窗",
                           systemImage: "pip", action: { hud.toggle(for: profileID) })
                        .fixedSize()
                }
                Menu {
                    Toggle("按通道显示带宽", isOn: $stackBandwidth)
                    Divider()
                    Button("连接历史") {
                        openWindow(id: AppDelegate.performanceWindowID,
                                   value: PerformanceDestination.history(profileID: profileID))
                    }
                    if let exportDiagnostics {
                        Button("导出诊断包…") {
                            if let context = diagnosticsContext { exportDiagnostics(context) }
                        }
                    }
                    if let logURL {
                        Button("打开日志") { NSWorkspace.shared.open(logURL) }
                    }
                } label: {
                    Label("更多", systemImage: "ellipsis.circle")
                }
                .fixedSize()
            }
            .frame(height: SoleilTheme.monitorControlsHeight)
            if !isLive {
                HStack {
                    Text("历史回放").font(.subheadline.weight(.semibold))
                    Button(playing ? "暂停回放" : "播放", systemImage: playing ? "pause.fill" : "play.fill") {
                        if pinnedAt == nil || pinnedAt == end { pinnedAt = start }
                        playing.toggle()
                    }
                    .disabled(end <= start)
                    Slider(value: playbackOffset, in: 0...max(1, end.timeIntervalSince(start))) {
                        Text("回放位置")
                    }
                    .disabled(end <= start)
                    Text(PerformanceFormat.duration((pinnedAt ?? end).timeIntervalSince(start)))
                        .font(SoleilTheme.monospaced)
                }
                .font(.callout)
                .frame(height: SoleilTheme.monitorControlsHeight)
            }
        }
    }

    private var measurementHeader: some View {
        let measurement = selectedSample
        let values = measurement?.values ?? [:]
        let frameSize = latestFrameSize(at: measurement?.sample.time ?? end)
        let codec = codecLabel(measurement)
        let remoteCPU = values[.remoteCPUPercent].map { PerformanceFormat.metric($0, unit: "%") }
            ?? remoteAvailability
        return VStack(alignment: .leading, spacing: SoleilTheme.monitorCompactSpacing) {
            HStack {
                if let reference {
                    Text(reference.startedAt, format: .dateTime.year().month().day().hour().minute().second())
                }
                Spacer()
                if let selection {
                    Text("选中 \(selection.formatted(.dateTime.hour().minute().second()))")
                    Button("清除选择", systemImage: "xmark.circle") {
                        hoveredAt = nil
                        pinnedAt = nil
                    }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.borderless)
                    .disabled(pinnedAt == nil)
                }
            }
            .font(.caption).foregroundStyle(.secondary)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: SoleilTheme.monitorMetricMinWidth),
                                         spacing: SoleilTheme.monitorCompactSpacing)],
                      alignment: .leading, spacing: SoleilTheme.monitorCompactSpacing) {
                metric("状态", isLive ? coordinator.status(of: profileID)?.title ?? "会话进行中"
                       : summary?.disconnectReason.title ?? "会话已结束")
                metric("路线", reference.map { $0.routeName ?? PerformanceFormat.route($0.route) } ?? "—")
                if let transport = measurement?.sample.engine?.transport, transport == "tcp" || transport == "udp" {
                    metric("传输", transport == "udp" ? "UDP + TCP" : "TCP")
                }
                metric("分辨率与缩放", frameSize)
                metric("编码", codec)
                metric("显示帧率", PerformanceFormat.metric(values[.presentedFPS], unit: "fps"))
                if values[.rttMs] == nil, let latency = measurement?.sample.preconnectionLatency {
                    metric("延迟（连接前）", PerformanceFormat.metric(Double(latency.milliseconds), unit: "ms"))
                } else {
                    metric(measurement?.rttSource.map { "延迟 · \($0.label)" } ?? "延迟",
                           PerformanceFormat.metric(values[.rttMs], unit: "ms"),
                           detail: measurement?.roundTripDetail)
                        .help(measurement?.rttSource?.explanation ?? "")
                }
                metric("下行", PerformanceFormat.metric(values[.downloadMbps], unit: "Mbit/s"))
                metric(reference?.route == .direct ? "重传" : "回环重传",
                       PerformanceFormat.metric(values[.retransmits]))
                metric("引擎 CPU", PerformanceFormat.metric(values[.engineCPUPercent], unit: "%"))
                metric("远程 CPU", remoteCPU)
            }
            if isLive {
                // Always one row, so the header keeps its height when a hint comes and goes.
                let hint = StutterHint.evaluate(timeline.measurements.suffix(30))
                Label(hint ?? "卡顿分析：最近没有发现显示积压或延迟升高", systemImage: hint == nil ? "checkmark.circle" : "exclamationmark.bubble")
                    .font(.caption)
                    .foregroundStyle(hint == nil ? .secondary : .primary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .help(hint ?? "最近几秒的解码帧、显示帧、显示耗时和延迟")
            }
        }
    }

    private func metric(_ title: String, _ value: String, detail: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: SoleilTheme.monitorMetricSpacing) {
            Text(title).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            Text(value).font(.headline.monospacedDigit()).lineLimit(2)
            if let detail {
                Text(detail).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, minHeight: SoleilTheme.monitorMetricMinHeight, alignment: .topLeading)
        .padding(SoleilTheme.monitorCompactSpacing)
        .background(SoleilTheme.cardBackground, in: RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius))
        .accessibilityElement(children: .combine)
    }

    private var channelTable: some View {
        let rows = channelVolumes
        let total = rows.reduce(0) { $0 + $1.total }
        return GroupBox("通道占比") {
            if rows.isEmpty {
                Text("暂无通道记录").foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                Grid(alignment: .trailing, horizontalSpacing: SoleilTheme.monitorCompactSpacing) {
                    GridRow {
                        Text("通道").gridColumnAlignment(.leading)
                        Text("接收")
                        Text("发送")
                        Text("占比")
                    }
                    .font(.caption).foregroundStyle(.secondary)
                    Divider()
                    ForEach(rows) { row in
                        GridRow {
                            Text(row.id)
                            Text(PerformanceFormat.bytes(row.received))
                            Text(PerformanceFormat.bytes(row.sent))
                            Text(total > 0 ? (row.total / total).formatted(.percent.precision(.fractionLength(1))) : "—")
                        }
                        .monospacedDigit()
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        // Both panels share one height, so the pair stays even however many rows each has.
        .frame(maxWidth: .infinity, minHeight: SoleilTheme.monitorPanelHeight, maxHeight: SoleilTheme.monitorPanelHeight)
    }

    private var eventTimeline: some View {
        let events = Self.collapsed(timeline.events.filter { chartRange.contains($0.time) })
        return GroupBox("事件时间线") {
            if events.isEmpty {
                Text("所选时段没有事件").foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: SoleilTheme.monitorMetricSpacing) {
                        ForEach(Array(events.enumerated().reversed()), id: \.offset) { _, entry in
                            let event = entry.event
                            Button {
                                playing = false
                                hoveredAt = nil
                                pinnedAt = event.time
                                if isLive && pausedAt == nil { pausedAt = end }
                            } label: {
                                HStack {
                                    Image(systemName: event.kind.monitorIcon).foregroundStyle(event.kind.monitorColor)
                                    Text(event.kind.monitorTitle)
                                    if let detail = eventDetail(event) {
                                        Text(detail).foregroundStyle(.secondary)
                                    }
                                    if entry.count > 1 {
                                        Text("×\(entry.count)").font(.caption.monospacedDigit())
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Text(event.time, format: .dateTime.hour().minute().second())
                                        .font(SoleilTheme.monospaced)
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .padding(.vertical, SoleilTheme.monitorMetricSpacing)
                            .background(pinnedAt == event.time ? SoleilTheme.iconBackground : Color.clear,
                                        in: RoundedRectangle(cornerRadius: SoleilTheme.iconCornerRadius))
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: SoleilTheme.monitorPanelHeight, maxHeight: SoleilTheme.monitorPanelHeight)
    }

    /// Runs of the same event within a few seconds (a burst of engine warnings) become one row.
    static func collapsed(_ events: [MetricsEvent]) -> [(event: MetricsEvent, count: Int)] {
        var result: [(event: MetricsEvent, count: Int)] = []
        for event in events {
            if let last = result.last, last.event.kind == event.kind, last.event.detail == event.detail,
               event.time.timeIntervalSince(last.event.time) < 5 {
                result[result.count - 1].count += 1
            } else {
                result.append((event, 1))
            }
        }
        return result
    }

    private var playbackOffset: Binding<Double> {
        Binding { (pinnedAt ?? end).timeIntervalSince(start) } set: {
            playing = false
            pinnedAt = start.addingTimeInterval($0)
        }
    }

    private var diagnosticsContext: MonitorDiagnosticsContext? {
        reference.map {
            MonitorDiagnosticsContext(session: $0, summary: summary, records: records,
                                      range: chartRange, logURL: logURL)
        }
    }

    private var remoteAvailability: String {
        switch snapshot?.remoteLoadAvailability {
        case .disabled: "采集已关闭"
        case .noSSH, .needsAuthentication: "需免密 SSH"
        case .checking: "正在采集"
        case .unsupported: "暂不支持"
        case .unavailable: "不可用"
        case .available, nil: "—"
        }
    }

    private func latestFrameSize(at date: Date) -> String {
        let (width, height) = remoteDimensions(at: date)
        guard let width, let height else { return "—" }
        if let percent = reference?.desktopScalePercent {
            return "\(width) × \(height) · \(percent)%"
        }
        let engine = isLive && selection == nil ? snapshot?.engineStats : selectedSample?.sample.engine
        if let scale = engine?.scale, scale.isFinite, scale > 0 {
            return "\(width) × \(height) · \(PerformanceFormat.metric(scale))×"
        }
        return "\(width) × \(height)"
    }

    private func remoteDimensions(at date: Date) -> (Int?, Int?) {
        let lastWithSize = timeline.measurements.last {
            $0.sample.time <= date && $0.sample.engine?.width != nil && $0.sample.engine?.height != nil
        }
        let engine = lastWithSize?.sample.engine
        let liveSize = selection == nil ? (snapshot?.width, snapshot?.height) : (nil, nil)
        return (engine?.width ?? liveSize.0, engine?.height ?? liveSize.1)
    }

    private var alignment: PixelAlignment? {
        if isLive { return snapshot?.pixelAlignment }
        guard let sample = selectedSample?.sample else { return nil }
        let (width, height) = remoteDimensions(at: sample.time)
        return PixelAlignment(pixelDensity: reference?.pixelDensity, remoteWidth: width, remoteHeight: height,
                              engine: sample.engine)
    }

    private func alignmentNotice(_ alignment: PixelAlignment) -> some View {
        var repair: (() -> Void)?
        if isLive {
            repair = {
                guard snapshot?.endedAt == nil, snapshot != nil else { return }
                coordinator.runControl(.pixelAlign, for: profileID)
            }
        }
        return GroupBox {
            PixelAlignmentNotice(alignment: alignment, repair: repair,
                                 canRepair: isLive && coordinator.canControl(profileID))
        }
    }

    private func codecLabel(_ selected: PerformanceMeasurement?) -> String {
        let measurement = selected?.sample.engine?.cmds?.isEmpty == false ? selected :
            timeline.measurements.last {
                $0.sample.time <= (selected?.sample.time ?? end) && $0.sample.engine?.cmds?.isEmpty == false
            }
        guard let engine = measurement?.sample.engine, let commands = engine.cmds,
              let name = commands.max(by: { $0.value < $1.value })?.key else { return "—" }
        let codec = name.hasPrefix("avc") || name == "rfx" ? name.uppercased() : name
        guard let hardware = engine.hwDecode else { return codec }
        return codec + (hardware ? " · 硬件解码" : " · 软件解码")
    }

    /// `EngineDiagnosticEvent` categories.
    private static let engineCategories = [
        "transport": "网络传输", "graphics": "图形", "audio": "音频", "devices": "设备重定向",
        "security": "安全", "engine": "引擎",
    ]

    private func eventDetail(_ event: MetricsEvent) -> String? {
        switch (event.kind, event.detail) {
        case (.networkChange, "offline"): "离线"
        case (.networkChange, "online"): "在线"
        case (.reconnecting, let detail?): detail.split(separator: "/").prefix(2).joined(separator: "/")
        case (.warning, "engine"), (.error, "engine"): nil
        case (.warning, let detail?), (.error, let detail?): Self.engineCategories[detail] ?? detail
        default: event.detail
        }
    }

    private func updateHover(_ date: Date?) {
        // Scrolling moves the charts under a still pointer. Those aren't hovers: following them
        // re-rendered every chart on each scroll step, which made scrolling stutter.
        if NSApp.currentEvent?.type == .scrollWheel {
            if hoveredAt != nil { hoveredAt = nil }
            return
        }
        // Snap to the nearest sample, so moving the pointer (or scrolling under it) redraws
        // only when the cursor crosses a sample, not on every mouse event.
        let snapped = date.flatMap { timeline.measurement(nearest: $0)?.sample.time } ?? date
        if hoveredAt != snapped { hoveredAt = snapped }
    }

    private func togglePause() {
        if pausedAt == nil { pausedAt = end }
        else {
            pausedAt = nil
            pinnedAt = nil
        }
    }

    private func play() async {
        while !Task.isCancelled, let position = pinnedAt, position < end {
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            pinnedAt = min(end, position.addingTimeInterval(0.25))
        }
        if !Task.isCancelled { playing = false }
    }

    private func loadArchive() async {
        let current = snapshot
        let store = coordinator.metrics.store
        let oldest = current?.recentRecords.first?.time
        let prefix: [MetricsRecord]
        if let current, current.endedAt == nil {
            if let oldest, oldest > current.session.startedAt, current.recentRecords.count >= 900 {
                let stored = await store.records(for: sessionID, in: current.session.startedAt...oldest)
                prefix = stored.filter { $0.time < oldest }
            } else {
                prefix = []
            }
        } else {
            if current?.endedAt != nil { await coordinator.metrics.waitForFinishedSessions() }
            prefix = await store.records(for: sessionID)
        }
        let resolvedURL = await store.logFileURL(for: sessionID)
        let resolvedSummary = current?.endedAt == nil && current != nil ? nil
            : await store.history(for: profileID).first { $0.id == sessionID }
        guard !Task.isCancelled else { return }
        archive = prefix
        archiveComplete = current?.endedAt != nil || current == nil
        summary = resolvedSummary
        logURL = resolvedURL
        archiveRevision = UUID()
        loaded = true
    }

    private func prepareTimeline() async {
        let current = snapshot
        let merged: [MetricsRecord]
        let recent = current?.recentRecords ?? []
        merged = archiveComplete && !archive.isEmpty ? archive : archive + recent
        let nominal = reference?.troubleshooting == true ? 0.25 : 1
        let result = await Task.detached(priority: .userInitiated) {
            PerformanceTimeline(records: merged, nominalInterval: nominal)
        }.value
        guard !Task.isCancelled else { return }
        records = merged
        timeline = result
    }
}

struct PerformanceHistoryView: View {
    let profileID: UUID
    let profileName: String
    let store: MetricsStore
    var routeNames: [UUID: String] = [:]

    @Environment(\.openWindow) private var openWindow
    @State private var summaries: [MetricsSessionSummary]?
    @State private var speedTests: [SpeedTestHistoryRecord] = []

    var body: some View {
        Group {
            if let summaries {
                if summaries.isEmpty && speedTests.isEmpty {
                    ContentUnavailableView("暂无连接历史", systemImage: "clock.arrow.circlepath")
                } else {
                    List {
                        if !speedTests.isEmpty {
                            Section("测速记录") {
                                ForEach(speedTests) { test in
                                    LabeledContent {
                                        Text(SpeedTestFormat.summary(test.measurement))
                                            .foregroundStyle(.secondary)
                                    } label: {
                                        VStack(alignment: .leading) {
                                            Text(test.measuredAt, format: .dateTime.month().day().hour().minute().second())
                                            Text(speedTestName(test)).font(.caption).foregroundStyle(.secondary)
                                        }
                                    }
                                }
                            }
                        }
                        if !summaries.isEmpty {
                            Section("会话") {
                                if let median = ConnectionTiming.medianFirstFrame(in: summaries.compactMap(\.connectionTiming)) {
                                    LabeledContent("首帧中位数", value: SpeedTestFormat.quantity(median, unit: "ms"))
                                }
                                ForEach(summaries) { summary in
                                    Button {
                                        openWindow(id: AppDelegate.performanceWindowID,
                                           value: PerformanceDestination.session(profileID: profileID, sessionID: summary.id))
                                    } label: {
                                        entry(summary)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }
            } else {
                ProgressView("正在读取连接历史…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle("\(profileName) · 连接历史")
        .focusedSceneValue(\.performanceProfileID, profileID)
        .frame(minWidth: SoleilTheme.historyMinimumSize.width, minHeight: SoleilTheme.historyMinimumSize.height)
        .toolbar {
            Button("刷新", systemImage: "arrow.clockwise") { Task { await refresh() } }
        }
        .task { await refresh() }
    }

    private func refresh() async {
        speedTests = await store.speedTests(for: profileID, maximumAge: Double(AppSettings.metricsRetentionDays) * 86400)
        summaries = await store.history(for: profileID)
    }

    private func speedTestName(_ test: SpeedTestHistoryRecord) -> String {
        let route = test.routeID.map { routeNames[$0] ?? "路线 \($0.uuidString.prefix(8))" } ?? "当前连接"
        return route + (test.kind == .quick ? " · 连接前延迟" : " · 手动测速")
    }

    private func entry(_ summary: MetricsSessionSummary) -> some View {
        let stats = summary.statistics
        return HStack {
            VStack(alignment: .leading, spacing: SoleilTheme.monitorMetricSpacing) {
                Text(summary.session.startedAt, format: .dateTime.year().month().day().hour().minute().second())
                    .font(.headline)
                Text([summary.session.routeName ?? PerformanceFormat.route(summary.session.route),
                      PerformanceFormat.duration(summary.durationSeconds),
                      summary.disconnectReason.title].joined(separator: " · "))
                    .foregroundStyle(.secondary)
                Text([
                    "平均帧率 " + PerformanceFormat.metric(stats[.presentedFPS]?.average, unit: "fps"),
                    "下行 " + PerformanceFormat.metric(stats[.downloadMbps]?.average, unit: "Mbit/s"),
                    "延迟 " + PerformanceFormat.metric(stats[.rttMs]?.average, unit: "ms"),
                    "重连 \(summary.reconnectCount) 次",
                ].joined(separator: " · "))
                .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                if let timing = summary.connectionTiming {
                    ConnectionTimingBar(timing: timing)
                }
            }
            Spacer()
            Image(systemName: "chevron.right").foregroundStyle(.secondary)
        }
        .padding(.vertical, SoleilTheme.monitorCompactSpacing)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
