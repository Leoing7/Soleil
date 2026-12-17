import AppKit
import SoleilCore
import SwiftUI

extension SessionKeyboardMode {
    var notice: String {
        if fallback == .serverNoUnicode {
            return "远程电脑不支持文字输入，已使用按键模式"
        }
        return mode == .text ? "已切换到文字输入" : "已切换到按键模式"
    }
}

extension SessionInputStatus.Presentation {
    var title: String {
        switch self {
        case .local(let source?): return "输入：本机输入法（\(source.shortLabel)）"
        case .local(nil): return "输入：本机输入法"
        case .remoteKeys: return "输入：远端按键"
        }
    }

    var detail: String {
        if case let .local(source?) = self { return "\(title) · \(source.name)" }
        return title
    }
}

struct KeyboardModePicker: View {
    @Binding var selection: KeyboardMode
    let usesBundledEngine: Bool

    var body: some View {
        Picker("键盘输入", selection: $selection) {
            Text("按键（适合快捷键和游戏）").tag(KeyboardMode.scancode)
            Text("文字（本机输入法）").tag(KeyboardMode.text)
        }
        .disabled(!usesBundledEngine)
        .help(usesBundledEngine ? "⌃⌥⌘K 切换" : "需要内置引擎")
    }
}

struct KeyboardModeMenu: View {
    let coordinator: SessionCoordinator
    @FocusedValue(\.performanceProfileID) private var focusedProfile

    var body: some View {
        let profiles = coordinator.activeProfiles
        Menu("键盘输入") {
            if let focusedProfile, profiles.contains(where: { $0.id == focusedProfile }) {
                choices(for: focusedProfile)
            } else if profiles.count == 1, let profile = profiles.first {
                choices(for: profile.id)
            } else {
                ForEach(profiles) { profile in
                    Menu(profile.name) { choices(for: profile.id) }
                        .disabled(!coordinator.canSetKeyboardMode(.scancode, for: profile.id))
                }
            }
        }
        .disabled(!profiles.contains(where: { coordinator.canSetKeyboardMode(.scancode, for: $0.id) }))
    }

    @ViewBuilder private func choices(for profileID: UUID) -> some View {
        let state = coordinator.metrics.snapshot(for: profileID)?.keyboardMode
        if let status = coordinator.inputStatus(for: profileID) {
            Text(status.detail)
            Divider()
        }
        ForEach(KeyboardMode.allCases, id: \.self) { mode in
            Button {
                coordinator.setKeyboardMode(mode, for: profileID)
            } label: {
                if mode == state?.mode {
                    Label(mode.title, systemImage: "checkmark")
                } else {
                    Text(mode.title)
                }
            }
            .disabled(!coordinator.canSetKeyboardMode(mode, for: profileID))
            .help(mode == .text && state?.fallback == .serverNoUnicode
                  ? "远程电脑不支持文字输入" : mode.title)
        }
    }
}

extension SessionCoordinator {
    func inputStatus(for profileID: UUID) -> SessionInputStatus.Presentation? {
        guard hasEstablishedEngine(for: profileID) else { return nil }
        return metrics.snapshot(for: profileID)?.inputStatus.presentation
    }

    func inputStatusMenuItem(for profileID: UUID) -> NSMenuItem? {
        guard let status = inputStatus(for: profileID) else { return nil }
        let item = NSMenuItem(title: status.detail, action: nil, keyEquivalent: "")
        item.isEnabled = false
        return item
    }

    func canSetKeyboardMode(_ mode: KeyboardMode, for profileID: UUID) -> Bool {
        guard canControl(profileID), let state = metrics.snapshot(for: profileID)?.keyboardMode else { return false }
        return mode == .scancode || state.fallback != .serverNoUnicode
    }

    func setKeyboardMode(_ mode: KeyboardMode, for profileID: UUID) {
        guard canSetKeyboardMode(mode, for: profileID) else { return }
        runControl(.keyboardMode(mode), for: profileID)
    }
}

extension AppDelegate {
    func keyboardModeDockItem(for profileID: UUID) -> NSMenuItem {
        let menu = NSMenuItem(title: "键盘输入", action: nil, keyEquivalent: "")
        menu.isEnabled = coordinator.canSetKeyboardMode(.scancode, for: profileID)
        let modes = NSMenu(title: menu.title)
        modes.autoenablesItems = false
        if let status = coordinator.inputStatusMenuItem(for: profileID) {
            modes.addItem(status)
            modes.addItem(.separator())
        }
        let state = coordinator.metrics.snapshot(for: profileID)?.keyboardMode
        for (index, mode) in KeyboardMode.allCases.enumerated() {
            let item = NSMenuItem(title: mode.title, action: #selector(changeDockKeyboardMode(_:)), keyEquivalent: "")
            item.target = self
            item.tag = index
            item.representedObject = profileID.uuidString
            item.state = state?.mode == mode ? .on : .off
            item.isEnabled = coordinator.canSetKeyboardMode(mode, for: profileID)
            if mode == .text && state?.fallback == .serverNoUnicode {
                item.toolTip = "这台远程电脑不支持文字输入"
            }
            modes.addItem(item)
        }
        menu.submenu = modes
        return menu
    }

    @objc private func changeDockKeyboardMode(_ item: NSMenuItem) {
        guard let raw = item.representedObject as? String, let profileID = UUID(uuidString: raw),
              KeyboardMode.allCases.indices.contains(item.tag) else { return }
        coordinator.setKeyboardMode(KeyboardMode.allCases[item.tag], for: profileID)
    }
}
