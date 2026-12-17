import AppKit
import SoleilCore
import SwiftUI

extension AvatarColor {
    /// Bright on dark surfaces; a deeper shade on light ones so the letter or symbol stays readable.
    var color: Color {
        let (dark, light) = rgb
        return Color(nsColor: NSColor(name: nil) { $0.isDark ? NSColor(rgb: dark) : NSColor(rgb: light) })
    }
}

/// A machine's badge: the device's symbol (remote desktops) or the alias's first letter (SSH hosts)
/// on a soft tint of its colour. Status is never drawn on it.
struct MachineAvatar: View {
    enum Content: Equatable {
        case symbol(String)
        case letter(String)
    }

    let content: Content
    let color: AvatarColor
    var size: CGFloat = SoleilTheme.avatarSize

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * SoleilTheme.avatarCornerRatio, style: .continuous)
        let tint = color.color
        Group {
            switch content {
            case .symbol(let name):
                Image(systemName: name).font(.system(size: size * 0.46, weight: .medium))
            case .letter(let text):
                Text(text).font(.system(size: size * 0.48, weight: .semibold, design: .rounded))
            }
        }
        .foregroundStyle(tint)
        .frame(width: size, height: size)
        .background(shape.fill(tint.opacity(0.16)))
        .overlay(shape.strokeBorder(tint.opacity(0.28), lineWidth: 1))
        .accessibilityHidden(true)
    }
}

extension MachineAvatar {
    /// A remote desktop: its icon in its chosen or automatic colour.
    init(device profile: ConnectionProfile, size: CGFloat = SoleilTheme.avatarSize) {
        self.init(content: .symbol(DeviceIconCatalog.icon(for: profile.iconID).symbol),
                  color: profile.effectiveAvatarColor, size: size)
    }

    /// An SSH host: the alias's first letter in its chosen or automatic colour.
    init(host alias: String, color: AvatarColor?, size: CGFloat = SoleilTheme.avatarSize) {
        self.init(content: .letter(alias.first.map { String($0).uppercased() } ?? "?"),
                  color: color ?? .automatic(forName: alias), size: size)
    }
}

/// The editor's colour row: 自动 plus the eight colours, previewed on the machine's own badge.
struct AvatarColorPicker: View {
    @Binding var selection: AvatarColor?
    /// The colour 自动 stands for.
    let automatic: AvatarColor

    var body: some View {
        HStack(spacing: 8) {
            swatch(nil, color: automatic.color, help: "自动（\(automatic.title)）") {
                Image(systemName: "wand.and.stars").font(.system(size: 9, weight: .bold)).foregroundStyle(.white)
            }
            ForEach(AvatarColor.allCases, id: \.self) { color in
                swatch(color, color: color.color, help: color.title) { EmptyView() }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("颜色")
    }

    private func swatch(_ value: AvatarColor?, color: Color, help: String,
                        @ViewBuilder mark: () -> some View) -> some View {
        let chosen = selection == value
        return Button {
            selection = value
        } label: {
            Circle()
                .fill(color)
                .frame(width: 18, height: 18)
                .overlay(mark())
                .padding(3)
                .overlay(Circle().strokeBorder(chosen ? Color.primary.opacity(0.85) : .clear, lineWidth: 2))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(help)
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }
}
