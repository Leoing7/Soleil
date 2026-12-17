import AppKit
import SoleilCore
import SwiftUI

// MARK: 后台任务

/// 主机 › 后台任务: shown only when the host has jobs (they come from Agents or an earlier run).
/// The host page reads them while the host is logged in, so it never asks for a password.
struct HostJobsSection: View {
    let model: BackgroundJobsModel
    let alias: String
    @State private var pendingStop: RemoteJob?
    @State private var page = 0

    private var jobs: [RemoteJob] { model.hosts[alias]?.jobs ?? [] }

    var body: some View {
        if !jobs.isEmpty {
            Section {
                let paging = Paging(total: jobs.count, size: Paging.listSize, requested: page)
                ForEach(Array(jobs.page(paging))) { job in row(job) }
                PageBar(page: $page, paging: paging)
            } header: {
                HStack {
                    Text("后台任务")
                    Spacer()
                    Button { model.refresh(alias, interactive: false) } label: { Image(systemName: "arrow.clockwise") }
                        .buttonStyle(.borderless)
                        .help("刷新")
                }
            }
            .confirmationDialog("停止任务“\(pendingStop?.title ?? "")”？",
                                isPresented: Binding(get: { pendingStop != nil }, set: { if !$0 { pendingStop = nil } })) {
                Button("停止", role: .destructive) {
                    if let job = pendingStop { model.stopFromUI(alias, job: job) }
                    pendingStop = nil
                }
                Button("取消", role: .cancel) { pendingStop = nil }
            }
            .alert("后台任务", isPresented: Binding(get: { model.alert != nil }, set: { if !$0 { model.alert = nil } })) {
                Button("好") { model.alert = nil }
            } message: {
                Text(model.alert ?? "")
            }
        }
    }

    private func row(_ job: RemoteJob) -> some View {
        HStack(spacing: 10) {
            stateIcon(job)
            VStack(alignment: .leading, spacing: 2) {
                Text(job.title).font(.system(.body, design: .monospaced)).lineLimit(1).help(job.title)
                Text(detail(job)).font(.caption).foregroundStyle(SoleilTheme.secondaryText)
            }
            Spacer()
            Button("输出") {
                LogWindows.open?(LogTarget(alias: alias, path: JobScript.outputPath(id: job.id), title: job.title))
            }
            if job.state == .running {
                Button("停止…") { pendingStop = job }
            } else {
                Button { model.remove(alias, job: job) } label: { Image(systemName: "trash") }
                    .buttonStyle(.borderless)
                    .help("删除这个任务和它的输出")
            }
        }
    }

    private func detail(_ job: RemoteJob) -> String {
        var parts: [String] = []
        switch job.state {
        case .running: parts.append("运行中")
        case .done: parts.append(job.succeeded ? "已完成" : "退出 \(job.exitStatus.map(String.init) ?? "?")")
        case .stopped: parts.append("已停止")
        case .lost: parts.append("已中断")
        }
        if let started = job.started { parts.append(started.formatted(date: .abbreviated, time: .shortened) + " 开始") }
        parts.append(ByteCountFormatter.string(fromByteCount: Int64(job.outputSize), countStyle: .file))
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func stateIcon(_ job: RemoteJob) -> some View {
        switch job.state {
        case .running: Image(systemName: "circle.fill").foregroundStyle(SoleilTheme.reachabilityOnline)
        case .done: Image(systemName: job.succeeded ? "checkmark.circle" : "xmark.circle")
            .foregroundStyle(job.succeeded ? SoleilTheme.secondaryText : SoleilTheme.danger)
        case .stopped, .lost: Image(systemName: "stop.circle").foregroundStyle(SoleilTheme.warning)
        }
    }
}

// MARK: 日志窗口

struct LogWindow: View {
    @State private var model: LogFollowModel
    @State private var filter = ""
    @State private var follows = true

    init(target: LogTarget, tool: SSHToolModel) {
        _model = State(initialValue: LogFollowModel(target: target, tool: tool))
    }

    private var shown: [(offset: Int, element: String)] {
        let all = Array(model.lines.enumerated())
        guard !filter.isEmpty else { return all }
        return all.filter { $0.element.localizedCaseInsensitiveContains(filter) }
    }

    var body: some View {
        ScrollViewReader { proxy in
            List(shown, id: \.offset) { line in
                Text(line.element.isEmpty ? " " : line.element)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Color.white.opacity(0.86))
                    .textSelection(.enabled)
                    .listRowInsets(EdgeInsets(top: 0, leading: 10, bottom: 0, trailing: 10))
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                    .id(line.offset)
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(SoleilTheme.codeBackground)
            .environment(\.colorScheme, .dark)
            .environment(\.defaultMinListRowHeight, 14)
            .onChange(of: model.lines.count) {
                if follows, let last = shown.last { proxy.scrollTo(last.offset, anchor: .bottom) }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            HStack(spacing: 6) {
                Circle()
                    .fill(model.paused ? SoleilTheme.warning : (model.running ? SoleilTheme.reachabilityOnline : SoleilTheme.secondaryText))
                    .frame(width: 7, height: 7)
                Text(model.paused ? "已暂停" : model.state).foregroundStyle(.secondary)
                Spacer()
                Text("\(model.lines.count) 行").foregroundStyle(.secondary).monospacedDigit()
            }
            .font(.caption)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(.bar)
        }
        .searchable(text: $filter, placement: .toolbar, prompt: "筛选")
        .toolbar {
            ToolbarItemGroup {
                Toggle(isOn: $follows) { Label("跟随最新", systemImage: "arrow.down.to.line") }
                    .help("跟随最新")
                Toggle(isOn: Binding(get: { model.paused }, set: { model.setPaused($0) })) {
                    Label("暂停", systemImage: "pause")
                }
                .help("暂停")
                Button { model.clear() } label: { Label("清空", systemImage: "trash") }
                    .help("清空")
                Button { model.restart() } label: { Label("重新连接", systemImage: "arrow.clockwise") }
                    .help("重新连接")
            }
        }
        .navigationTitle(model.target.title ?? (model.target.path as NSString).lastPathComponent)
        .navigationSubtitle("\(model.target.alias) · \(model.target.path)")
        .frame(minWidth: 560, minHeight: 320)
        .onAppear { model.start() }
        .onDisappear { model.stop() }
    }
}

// MARK: 操作记录

struct ActivityPage: View {
    let recorder: ActivityRecorder
    @State private var search = ""
    @State private var area: ActivityRecord.Area?
    @State private var confirmsClear = false
    @State private var listPage = 0

    private var shown: [ActivityRecord] {
        recorder.records.filter { record in
            (area == nil || record.area == area)
                && (search.isEmpty || [record.host, record.action, record.detail, record.actor ?? ""]
                    .contains { $0.localizedCaseInsensitiveContains(search) })
        }
    }

    @FocusState private var searchFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: MainPage.activity.title, count: recorder.records.isEmpty ? nil : "\(recorder.records.count) 条") {
                PageSearchField(text: $search, prompt: "搜索记录", isFocused: $searchFocused)
                Button { recorder.export(shown) } label: { Label("导出", systemImage: "square.and.arrow.up") }
                    .buttonStyle(.card(.quiet))
                    .disabled(shown.isEmpty)
                    .help("导出为 CSV")
                Button { confirmsClear = true } label: { Image(systemName: "trash") }
                    .buttonStyle(.card(.quiet))
                    .disabled(recorder.records.isEmpty)
                    .help("清空")
            } filters: {
                FilterPills(items: [nil] + ActivityRecord.Area.allCases.map(Optional.some), selection: $area,
                            title: \.filterTitle) { area in
                    area.map { area in recorder.records.filter { $0.area == area }.count } ?? recorder.records.count
                }
            }
            content
                .frame(maxHeight: .infinity)
        }
        .navigationTitle(MainPage.activity.title)
        .focusedSceneValue(\.pageSearchFocus, PageSearchFocus(title: "查找记录") { searchFocused = true })
        .confirmationDialog("清空全部操作记录？", isPresented: $confirmsClear) {
            Button("清空", role: .destructive) { recorder.clear() }
        }
        .onAppear { recorder.load() }
    }

    @ViewBuilder
    private var content: some View {
        Group {
            if recorder.records.isEmpty {
                ContentUnavailableView("还没有操作记录", systemImage: MainPage.activity.symbol)
            } else if shown.isEmpty {
                if search.isEmpty {
                    ContentUnavailableView("没有这类记录", systemImage: MainPage.activity.symbol)
                } else {
                    ContentUnavailableView.search(text: search)
                }
            } else {
                let all = shown
                let paging = Paging(total: all.count, size: Paging.listSize, requested: listPage)
                let records = Array(all.page(paging))
                VStack(spacing: 0) {
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            ForEach(Array(records.enumerated()), id: \.element.id) { index, record in
                                if index > 0 {
                                    Rectangle().fill(SoleilTheme.hairlineDivider).frame(height: 1).padding(.leading, 40)
                                }
                                ActivityRow(record: record)
                            }
                        }
                        .modifier(SurfaceContainer())
                        .padding(SoleilTheme.gridPadding)
                        .padding(.top, -6)
                    }
                    .id(paging.page)
                    PageBar(page: $listPage, paging: paging)
                }
            }
        }
        .onChange(of: search) { listPage = 0 }
        .onChange(of: area) { listPage = 0 }
    }
}

extension Optional where Wrapped == ActivityRecord.Area {
    /// The 操作记录 filter's name: 全部 for no area.
    var filterTitle: String { self?.title ?? "全部" }
}

/// One record: whether it worked, what was done where, the details, and when. Only an Agent's
/// actions name who did them; the user's own carry no mark.
private struct ActivityRow: View {
    let record: ActivityRecord

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: record.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                .font(.system(size: 15))
                .foregroundStyle(record.ok ? SoleilTheme.reachabilityOnline : SoleilTheme.danger)
                .accessibilityLabel(record.ok ? "成功" : "失败")
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(record.action).fontWeight(.medium)
                    if !record.host.isEmpty {
                        Text(record.host).foregroundStyle(SoleilTheme.secondaryText)
                    }
                    if let actor = record.actor {
                        Label(actor, systemImage: "sparkles")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(SoleilTheme.aiControlColor)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(SoleilTheme.aiControlColor.opacity(0.12), in: Capsule())
                    }
                }
                .lineLimit(1)
                if !record.detail.isEmpty {
                    Text(record.detail)
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(record.detail)
                }
            }
            .layoutPriority(1)
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 2) {
                Text(timeText).monospacedDigit()
                Text(record.area.title)
            }
            .font(.caption)
            .foregroundStyle(SoleilTheme.secondaryText)
            .fixedSize()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    /// Today's records show the time only.
    private var timeText: String {
        Calendar.current.isDateInToday(record.time)
            ? record.time.formatted(date: .omitted, time: .standard)
            : record.time.formatted(date: .numeric, time: .shortened)
    }
}
