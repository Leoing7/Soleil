import SwiftUI

struct SessionSwitchMenu: View {
    let switcher: SessionSwitcher
    private let modifiers: EventModifiers = [.control, .option, .command]

    var body: some View {
        Menu("切换会话") {
            Button("上一个会话") { switcher.cycle(forward: false) }
                .keyboardShortcut(.leftArrow, modifiers: modifiers)
                .disabled(!switcher.canCycle)
            Button("下一个会话") { switcher.cycle(forward: true) }
                .keyboardShortcut(.rightArrow, modifiers: modifiers)
                .disabled(!switcher.canCycle)
            let numbered = Array(switcher.profiles.prefix(9).enumerated())
            if !numbered.isEmpty {
                Divider()
                ForEach(numbered, id: \.element.id) { index, profile in
                    Button("\(index + 1). \(profile.name)") { switcher.activate(number: index + 1) }
                        .keyboardShortcut(KeyEquivalent(Character(String(index + 1))), modifiers: modifiers)
                        .disabled(!switcher.canActivate(profile.id))
                }
            }
        }
    }
}

struct SessionSwitchNotice: View {
    let name: String
    let number: Int

    var body: some View {
        HStack(spacing: SoleilTheme.monitorCompactSpacing) {
            Text(number.formatted()).monospacedDigit().foregroundStyle(.secondary)
            Text(name).fontWeight(.semibold).lineLimit(1)
        }
        .padding(SoleilTheme.monitorCompactSpacing)
        .frame(width: SoleilTheme.sessionSwitchNoticeSize.width, height: SoleilTheme.sessionSwitchNoticeSize.height)
        .soleilGlass(in: RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius))
    }
}

struct FileSessionCommands: View {
    let coordinator: SessionCoordinator

    var body: some View {
        let profiles = coordinator.activeFileProfiles.filter { coordinator.canSaveFileSession($0.id) }
        if let profile = profiles.first, profiles.count == 1 {
            Button("存为设备…") { coordinator.saveFileSession(profile.id) }
        } else {
            Menu("存为设备…") {
                ForEach(profiles) { profile in
                    Button(profile.name) { coordinator.saveFileSession(profile.id) }
                }
            }
            .disabled(profiles.isEmpty)
        }
    }
}
