import SoleilCore
import SwiftUI

struct SystemShortcutSection: View {
    @Binding var options: SystemShortcutOptions
    let deviceIconID: String
    let engineSource: EngineSource
    let sound: DeviceOptions.SoundPlayback

    var body: some View {
        Section {
            Picker("把系统快捷键发给远程", selection: $options.mode) {
                Text("跟随设备默认（\(SystemShortcutOptions().resolvedMode(deviceIconID: deviceIconID).title)）")
                    .tag(SystemShortcutMode?.none)
                ForEach(SystemShortcutMode.allCases, id: \.self) { mode in
                    Text(mode.title).tag(Optional(mode))
                }
            }
            .disabled(engineSource != .bundled)
            .help(engineSource == .bundled ? "需要在系统设置中允许 Soleil 使用辅助功能" : "此选项需要内置引擎")
            if options.resolvedMode(deviceIconID: deviceIconID) != .off {
                ForEach(SystemShortcutGroup.allCases, id: \.self) { group in
                    Toggle(LocalizedStringKey(group.title), isOn: groupBinding(group))
                        .help(groupHelp(group))
                        .disabled(engineSource != .bundled)
                }
            }
        }
    }

    private func groupBinding(_ group: SystemShortcutGroup) -> Binding<Bool> {
        Binding(get: { options.groups.contains(group) }, set: { enabled in
            if enabled { options.groups.insert(group) } else { options.groups.remove(group) }
        })
    }

    private func groupHelp(_ group: SystemShortcutGroup) -> String {
        switch group {
        case .appSwitcher: "⌘Tab 和 ⌘`"
        case .spotlight: "⌘空格"
        case .appMenu: "⌘Q、⌘H、⌘M、⌘W 和 ⌘,"
        case .missionControl: "⌃方向键和 F3"
        case .screenshot: "⌘⇧3、⌘⇧4 和 ⌘⇧5"
        case .media:
            sound == .local
                ? "播放、暂停与切歌"
                : "播放、暂停、切歌与音量"
        }
    }
}
