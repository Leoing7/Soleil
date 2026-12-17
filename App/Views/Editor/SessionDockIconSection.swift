import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// UI-level selection state for a device's macOS Dock session icon.
/// Decoupled from persistence so the editor UI stays previewable and easy to bind to `ConnectionProfile`.
enum SessionDockIconSelection: Equatable, Sendable {
    case automatic
    case custom
}

/// Device editor section for choosing how a running session appears on the macOS Dock:
/// a Dock preview with the host name, the automatic initial, and an uploaded image.
struct SessionDockIconSection: View {
    let hostName: String
    /// The device's initial on its badge colour, drawn from the editor's draft.
    let automaticImage: NSImage
    @Binding var selection: SessionDockIconSelection
    let customImage: NSImage?
    var customError: String? = nil
    let onPickCustomFile: (URL) -> Void
    let onClearCustom: () -> Void

    @State private var hoveredTileID: String?

    private var trimmedHostName: String {
        let trimmed = hostName.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "未命名主机" : trimmed
    }

    private var activePreviewImage: NSImage {
        switch selection {
        case .automatic:
            return automaticImage
        case .custom:
            // Both the draft and saved preview already contain the final mask.
            return customImage ?? automaticImage
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            SessionDockPreviewBar(
                hostName: trimmedHostName,
                sessionImage: activePreviewImage
            )

            LazyVGrid(columns: [GridItem(.adaptive(minimum: 74), spacing: 8)], spacing: 8) {
                tile(
                    id: "__default__",
                    title: "默认",
                    subtitle: "名称首字",
                    selected: selection == .automatic,
                    image: automaticImage
                ) {
                    selection = .automatic
                }

                if let customImage {
                    tile(
                        id: "__custom__",
                        title: "自定义",
                        subtitle: "已上传",
                        selected: selection == .custom,
                        image: customImage
                    ) {
                        selection = .custom
                    }
                }
            }

            HStack(spacing: 8) {
                Button {
                    presentImagePicker()
                } label: {
                    Label(customImage == nil ? "上传自定义图标…" : "更换自定义图标…", systemImage: "photo.badge.plus")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                if customImage != nil {
                    Button("清除自定义", role: .destructive) {
                        onClearCustom()
                        if selection == .custom {
                            selection = .automatic
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                Spacer(minLength: 0)
            }

            if let customError, !customError.isEmpty {
                Label(customError, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.danger)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("程序坞图标")
    }

    private func tile(
        id: String,
        title: String,
        subtitle: String,
        selected: Bool,
        image: NSImage?,
        action: @escaping () -> Void
    ) -> some View {
        let hovered = hoveredTileID == id
        return Button(action: action) {
            VStack(spacing: 4) {
                ZStack(alignment: .topTrailing) {
                    Group {
                        if let image {
                            Image(nsImage: image)
                                .resizable()
                                .interpolation(.high)
                                .aspectRatio(contentMode: .fit)
                        } else {
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(Color.primary.opacity(0.08))
                        }
                    }
                    .frame(width: 44, height: 44)

                    if selected {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 13, weight: .bold))
                            .foregroundStyle(.white, SoleilTheme.accent)
                            .offset(x: 4, y: -3)
                    }
                }

                Text(title)
                    .font(.system(size: 11, weight: selected ? .semibold : .regular))
                    .foregroundStyle(selected ? Color.primary : SoleilTheme.secondaryText)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 7)
            .padding(.horizontal, 4)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(
                        selected
                            ? SoleilTheme.accent.opacity(0.13)
                            : Color.primary.opacity(hovered ? 0.05 : 0)
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(
                        selected
                            ? SoleilTheme.accent.opacity(0.85)
                            : Color.primary.opacity(hovered ? 0.12 : 0),
                        lineWidth: selected ? 1.5 : 1
                    )
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { inside in
            if inside {
                hoveredTileID = id
            } else if hoveredTileID == id {
                hoveredTileID = nil
            }
        }
        .animation(SoleilMotion.hover, value: selected)
        .animation(SoleilMotion.hover, value: hovered)
        .help("\(title) · \(subtitle)")
        .accessibilityLabel("\(title)，\(subtitle)")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func presentImagePicker() {
        let panel = NSOpenPanel()
        panel.title = "选择程序坞图标"
        panel.message = "PNG、JPG、HEIC、ICNS、TIFF 或 WebP，不超过 10 MB"
        panel.prompt = "选用"
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowedContentTypes = SessionDockIconStore.supportedTypes

        if let window = NSApp.keyWindow {
            panel.beginSheetModal(for: window) { response in
                if response == .OK, let url = panel.url {
                    onPickCustomFile(url)
                }
            }
        } else if panel.runModal() == .OK, let url = panel.url {
            onPickCustomFile(url)
        }
    }
}

/// Compact macOS Dock mockup illustrating how the running session icon and host title tooltip
/// appear alongside the main Soleil app icon.
struct SessionDockPreviewBar: View {
    let hostName: String
    let sessionImage: NSImage

    var body: some View {
        VStack(spacing: 6) {
            VStack(spacing: 4) {
                // Dock hover tooltip aligned above the session icon.
                HStack(spacing: 14) {
                    Color.clear.frame(width: 44, height: 1)

                    VStack(spacing: 0) {
                        Text(hostName)
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: 160)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 3.5)
                            .background(
                                Capsule()
                                    .fill(Color.black.opacity(0.76))
                                    .overlay(Capsule().strokeBorder(Color.white.opacity(0.18), lineWidth: 0.75))
                            )
                        DockTooltipArrow()
                            .fill(Color.black.opacity(0.76))
                            .frame(width: 9, height: 4.5)
                    }
                }

                // Translucent macOS Dock tray.
                HStack(alignment: .bottom, spacing: 14) {
                    dockItem(
                        image: SessionDockIconCatalog.defaultSessionImage(),
                        opacity: 0.72,
                        active: true
                    )

                    Rectangle()
                        .fill(Color.white.opacity(0.18))
                        .frame(width: 1, height: 34)
                        .padding(.bottom, 8)

                    dockItem(
                        image: sessionImage,
                        opacity: 1.0,
                        active: true
                    )
                }
                .padding(.horizontal, 18)
                .padding(.top, 7)
                .padding(.bottom, 5)
                .background(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .fill(
                            LinearGradient(
                                colors: [
                                    Color(nsColor: NSColor(rgb: 0x262830)).opacity(0.88),
                                    Color(nsColor: NSColor(rgb: 0x17181E)).opacity(0.92),
                                ],
                                startPoint: .top,
                                endPoint: .bottom
                            )
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.16), lineWidth: 0.8)
                        )
                )
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(
                        LinearGradient(
                            colors: [
                                Color(nsColor: NSColor(rgb: 0x192338)).opacity(0.55),
                                Color(nsColor: NSColor(rgb: 0x10131C)).opacity(0.72),
                            ],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .strokeBorder(SoleilTheme.cardBorder, lineWidth: 1)
                    )
            )
        }
    }

    private func dockItem(image: NSImage, opacity: Double, active: Bool) -> some View {
        VStack(spacing: 3) {
            Image(nsImage: image)
                .resizable()
                .interpolation(.high)
                .aspectRatio(contentMode: .fit)
                .frame(width: 44, height: 44)
                .opacity(opacity)
            Circle()
                .fill(Color.white.opacity(active ? 0.85 : 0))
                .frame(width: 4, height: 4)
        }
    }
}

private struct DockTooltipArrow: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
        path.closeSubpath()
        return path
    }
}
