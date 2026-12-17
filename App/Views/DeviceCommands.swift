import AppKit
import SoleilCore
import SwiftUI

/// What the 设备 menu acts on: the main window's selection, while no sheet is up there.
struct DeviceCommandTarget {
    /// The selection in display order.
    var ids: [UUID]
    var status: (UUID) -> SessionStatus?
    var canBrowseFiles: (UUID) -> Bool
    var actions: DeviceActions
    /// ⌘F: puts the cursor in the toolbar's search field.
    var focusSearch: () -> Void
}

private struct DeviceCommandTargetKey: FocusedValueKey {
    typealias Value = DeviceCommandTarget
}

extension FocusedValues {
    var deviceCommandTarget: DeviceCommandTarget? {
        get { self[DeviceCommandTargetKey.self] }
        set { self[DeviceCommandTargetKey.self] = newValue }
    }
}

/// While Soleil is not the active app it has no key window, so the focused value is
/// gone and the 设备 menu, read through the accessibility API (as UI automation does), was all
/// disabled. Then the menu acts on the main window's last target. While Soleil is active the key
/// window decides as before, so a Files window keeps its own ⌘F, ⌘D and ⌘↩.
@MainActor @Observable
final class MainWindowCommandTarget {
    /// The main window's target, nil while a sheet is up there or the window is closed.
    var target: DeviceCommandTarget?
    private(set) var appIsActive = NSApplication.shared.isActive
    @ObservationIgnored private var observers: [NSObjectProtocol] = []

    init() {
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.appIsActive = true }
            },
            center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.appIsActive = false }
            },
        ]
    }

    func resolve(_ focused: DeviceCommandTarget?) -> DeviceCommandTarget? {
        appIsActive ? focused : focused ?? target
    }
}

/// The 设备 menu. Titles follow the state ("切换到会话窗口", "连接 3 台设备"); items without a
/// target are disabled.
struct DeviceCommands: View {
    let monitor: ReachabilityMonitor
    let mainWindow: MainWindowCommandTarget
    @FocusedValue(\.deviceCommandTarget) private var focusedTarget

    private var target: DeviceCommandTarget? { mainWindow.resolve(focusedTarget) }

    var body: some View {
        let ids = target?.ids ?? []
        let single = ids.count == 1 ? ids.first : nil
        let idle = ids.filter { target?.status($0) == nil }
        let running = ids.filter { target?.status($0) != nil }
        let wakeable = ids.filter { target?.actions.canWake($0) == true }

        Button(connectTitle(single: single, idle: idle)) {
            guard let target else { return }
            if let single { target.actions.connect(single) } else { target.actions.connectMany(idle) }
        }
        .keyboardShortcut(.return, modifiers: .command)
        .disabled(single.map { target?.status($0)?.canCancelBeforeSession == true } ?? idle.isEmpty)

        Divider()
        Button("编辑…") { if let single { target?.actions.edit(single) } }
            .keyboardShortcut("e")
            .disabled(single == nil)
        Button("复制") { if let single { target?.actions.duplicate(single) } }
            .keyboardShortcut("d")
            .disabled(single == nil)
        Button("浏览文件…") { if let single { target?.actions.browseFiles(single) } }
            .keyboardShortcut("f", modifiers: [.command, .shift])
            .disabled(single.map { target?.canBrowseFiles($0) != true } ?? true)

        Divider()
        Button(wakeable.count > 1 ? "唤醒 \(wakeable.count) 台设备" : "唤醒") { target?.actions.wakeMany(wakeable) }
            .keyboardShortcut("u", modifiers: [.command, .shift])
            .disabled(wakeable.isEmpty)
        Button(disconnectTitle(single: single, running: running)) {
            running.forEach { target?.actions.disconnect($0) }
        }
        .keyboardShortcut("d", modifiers: [.command, .shift])
        .disabled(running.isEmpty)

        Divider()
        Button("刷新在线状态", action: monitor.refresh)
            .keyboardShortcut("r")
            .disabled(!monitor.canRefresh)
    }

    private func connectTitle(single: UUID?, idle: [UUID]) -> String {
        if let single { return target?.status(single) == nil ? "连接" : "切换到会话窗口" }
        return idle.count > 1 ? "连接 \(idle.count) 台设备" : "连接"
    }

    private func disconnectTitle(single: UUID?, running: [UUID]) -> String {
        if let single, target?.status(single)?.hasConnected == false { return "取消连接" }
        return running.count > 1 ? "断开 \(running.count) 台设备" : "断开连接"
    }
}

/// 显示 › 网格 ⌘1, 列表 ⌘2; Y6: 排序方式 for the grid (the table sorts by its headers).
struct DeviceLayoutCommands: View {
    @AppStorage(AppSettingsKey.deviceLayout) private var layout: DeviceLayout = .grid
    @AppStorage(AppSettingsKey.deviceSort) private var sort: DeviceSort = .name

    var body: some View {
        Toggle("网格", isOn: Binding(get: { layout == .grid }, set: { if $0 { layout = .grid } }))
            .keyboardShortcut("1")
        Toggle("列表", isOn: Binding(get: { layout == .list }, set: { if $0 { layout = .list } }))
            .keyboardShortcut("2")
        Menu("排序方式") {
            ForEach(DeviceSort.allCases, id: \.self) { option in
                Toggle(option.title, isOn: Binding(get: { sort == option }, set: { if $0 { sort = option } }))
            }
        }
        .disabled(layout != .grid)
    }
}

/// ⌘F on a main window page without a device target (SSH 主机).
struct PageSearchFocus {
    let title: String
    let run: () -> Void
}

private struct PageSearchFocusKey: FocusedValueKey {
    typealias Value = PageSearchFocus
}

extension FocusedValues {
    var pageSearchFocus: PageSearchFocus? {
        get { self[PageSearchFocusKey.self] }
        set { self[PageSearchFocusKey.self] = newValue }
    }
}

/// 编辑 › 查找设备 ⌘F (查找主机 on the SSH 主机 page).
struct DeviceSearchCommand: View {
    @FocusedValue(\.deviceCommandTarget) private var target
    @FocusedValue(\.pageSearchFocus) private var page

    var body: some View {
        Button(target == nil ? page?.title ?? "查找设备" : "查找设备") {
            if let target { target.focusSearch() } else { page?.run() }
        }
        .keyboardShortcut("f")
        .disabled(target == nil && page == nil)
    }
}
