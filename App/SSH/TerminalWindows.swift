import AppKit
import Foundation
import SoleilCore
import Observation
import SwiftUI

/// A tab's panes: one terminal, or a row / column of further layouts.
indirect enum TerminalLayout {
    case pane(SSHTerminalPane)
    case split(Axis, [TerminalLayout])

    var panes: [SSHTerminalPane] {
        switch self {
        case .pane(let pane): return [pane]
        case .split(_, let children): return children.flatMap(\.panes)
        }
    }

    /// Replaces `target` with a split of it and `added`.
    func splitting(_ target: UUID, axis: Axis, adding added: SSHTerminalPane) -> TerminalLayout {
        switch self {
        case .pane(let pane):
            return pane.id == target ? .split(axis, [.pane(pane), .pane(added)]) : self
        case .split(let current, let children):
            // Splitting along the same axis adds a sibling instead of nesting.
            if current == axis, let index = children.firstIndex(where: {
                if case .pane(let pane) = $0 { return pane.id == target } else { return false }
            }) {
                var updated = children
                updated.insert(.pane(added), at: index + 1)
                return .split(current, updated)
            }
            return .split(current, children.map { $0.splitting(target, axis: axis, adding: added) })
        }
    }

    /// Removes a pane; nil when nothing is left.
    func removing(_ target: UUID) -> TerminalLayout? {
        switch self {
        case .pane(let pane):
            return pane.id == target ? nil : self
        case .split(let axis, let children):
            let kept = children.compactMap { $0.removing(target) }
            if kept.isEmpty { return nil }
            return kept.count == 1 ? kept[0] : .split(axis, kept)
        }
    }
}

@Observable
@MainActor
final class TerminalTab: Identifiable {
    let id = UUID()
    var layout: TerminalLayout
    var focused: UUID

    init(pane: SSHTerminalPane) {
        layout = .pane(pane)
        focused = pane.id
    }

    var panes: [SSHTerminalPane] { layout.panes }
    var focusedPane: SSHTerminalPane? { panes.first { $0.id == focused } ?? panes.first }
    var title: String {
        let panes = self.panes
        guard let first = focusedPane ?? panes.first else { return "终端" }
        return panes.count > 1 ? "\(first.title) +\(panes.count - 1)" : first.title
    }
}

@Observable
@MainActor
final class TerminalWindowModel: Identifiable {
    let id: UUID
    var tabs: [TerminalTab] = []
    var selected: UUID?
    var showsNotebook = false
    /// Opening order, for listing windows.
    let order: Int
    private static var opened = 0

    init(id: UUID = UUID()) {
        self.id = id
        Self.opened += 1
        order = Self.opened
    }

    var selectedTab: TerminalTab? { tabs.first { $0.id == selected } ?? tabs.first }
}

/// Every terminal window, tab and pane of the SSH tool.
@Observable
@MainActor
final class TerminalWorkspace {
    private(set) var windows: [UUID: TerminalWindowModel] = [:]
    /// The window new tabs go to.
    var lastActive: UUID?
    let tool: SSHToolModel
    /// Opens a window for a model id (set by the main window, which has `openWindow`).
    var showWindow: ((UUID) -> Void)?
    var openRemotePath: ((String, String) -> Void)?

    init(tool: SSHToolModel) {
        self.tool = tool
        let center = NSWorkspace.shared.notificationCenter
        center.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.allPanes.forEach { $0.wake() } }
        }
    }

    func window(_ id: UUID) -> TerminalWindowModel? { windows[id] }

    var allPanes: [SSHTerminalPane] { windows.values.flatMap { $0.tabs.flatMap(\.panes) } }

    private func makePane(_ alias: String, in window: TerminalWindowModel, tab: TerminalTab?,
                          command: String? = nil, title: String? = nil) -> SSHTerminalPane {
        let pane = SSHTerminalPane(alias: alias, tool: tool, command: command, title: title)
        pane.onClose = { [weak self] pane in self?.close(pane) }
        pane.onFocus = { [weak self, weak window] pane in
            guard let self, let window else { return }
            self.lastActive = window.id
            for tab in window.tabs where tab.panes.contains(where: { $0.id == pane.id }) { tab.focused = pane.id }
        }
        pane.openRemotePath = { [weak self] alias, path in self?.openRemotePath?(alias, path) }
        return pane
    }

    /// A terminal for `alias`: a new tab in the last used window, or a new window.
    func open(_ alias: String, newWindow: Bool = false, command: String? = nil, title: String? = nil) {
        if !newWindow, let id = lastActive, let window = windows[id] {
            addTab(alias, to: window, command: command, title: title)
            showWindow?(id)
            return
        }
        let window = TerminalWindowModel()
        windows[window.id] = window
        addTab(alias, to: window, command: command, title: title)
        lastActive = window.id
        showWindow?(window.id)
    }

    func addTab(_ alias: String, to window: TerminalWindowModel, command: String? = nil, title: String? = nil) {
        ActivityRecorder.shared.record(.terminal, host: alias, "打开终端", detail: title ?? "")
        let tab = TerminalTab(pane: makePane(alias, in: window, tab: nil, command: command, title: title))
        window.tabs.append(tab)
        window.selected = tab.id
    }

    func split(_ window: TerminalWindowModel, axis: Axis) {
        guard let tab = window.selectedTab, let focused = tab.focusedPane else { return }
        let added = makePane(focused.alias, in: window, tab: tab)
        tab.layout = tab.layout.splitting(focused.id, axis: axis, adding: added)
        tab.focused = added.id
    }

    func close(_ pane: SSHTerminalPane) {
        pane.close()
        for window in windows.values {
            for tab in window.tabs where tab.panes.contains(where: { $0.id == pane.id }) {
                if let layout = tab.layout.removing(pane.id) {
                    tab.layout = layout
                    if tab.focused == pane.id { tab.focused = layout.panes.first?.id ?? tab.focused }
                } else {
                    closeTab(tab, in: window)
                }
            }
        }
    }

    func closeTab(_ tab: TerminalTab, in window: TerminalWindowModel) {
        for pane in tab.panes { pane.close() }
        window.tabs.removeAll { $0.id == tab.id }
        if window.selected == tab.id { window.selected = window.tabs.last?.id }
    }

    /// The window closed: end its terminals.
    func windowClosed(_ id: UUID) {
        guard let window = windows[id] else { return }
        for tab in window.tabs { for pane in tab.panes { pane.close() } }
        windows[id] = nil
        if lastActive == id { lastActive = windows.keys.first }
    }

    func focus(_ pane: SSHTerminalPane) {
        for window in windows.values {
            for tab in window.tabs where tab.panes.contains(where: { $0.id == pane.id }) {
                window.selected = tab.id
                tab.focused = pane.id
                showWindow?(window.id)
                DispatchQueue.main.async { pane.view.window?.makeFirstResponder(pane.view) }
            }
        }
    }

    /// The pane commands go to: the focused one of the last used window.
    var activePane: SSHTerminalPane? {
        guard let id = lastActive, let window = windows[id] else { return nil }
        return window.selectedTab?.focusedPane
    }

    func closeAll() {
        for id in Array(windows.keys) { windowClosed(id) }
    }
}
