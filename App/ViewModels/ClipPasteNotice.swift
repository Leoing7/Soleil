import AppKit
import SoleilCore
import SwiftUI

/// §4: a floating list of the pastes of remote clipboard files into Mac apps that take a
/// while, at the top of the screen with the pointer, each with its progress and a cancel
/// button. Quick pastes never show (`ClipPasteTracker`).
@MainActor
final class ClipPasteNotice {
    private var tracker = ClipPasteTracker()
    private let rows = ClipPasteRows()
    private var panel: ClipPastePanel?
    private var ticker: Task<Void, Never>?
    private let cancel: (UUID, UInt32) -> Void

    init(cancel: @escaping (UUID, UInt32) -> Void) {
        self.cancel = cancel
    }

    func consume(_ transfer: ClipTransfer, session: UUID, sessionName: String) {
        tracker.consume(transfer, session: session, sessionName: sessionName, now: Date())
        refresh()
    }

    func sessionEnded(_ session: UUID) {
        tracker.sessionEnded(session, now: Date())
        refresh()
    }

    private func refresh() {
        let now = Date()
        tracker.prune(now: now)
        let visible = tracker.visible(now: now)
        if visible.isEmpty {
            panel?.orderOut(nil)
        } else {
            let resized = visible.count != rows.items.count || panel?.isVisible != true
            rows.items = visible
            if resized { place(count: visible.count) }
        }
        if tracker.isEmpty {
            ticker?.cancel()
            ticker = nil
        } else if ticker == nil {
            // Rows appear after a delay and leave after a while, without a new event
            ticker = Task { [weak self] in
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
                    self?.refresh()
                }
            }
        }
    }

    private func place(count: Int) {
        let size = CGSize(width: SoleilTheme.clipPasteNoticeWidth,
                          height: CGFloat(count) * SoleilTheme.clipPasteNoticeRowHeight + 12)
        let frame = SessionNoticePlacement.frame(size: size, engine: nil)
        let window = panel ?? makePanel(frame: frame)
        window.setFrame(frame, display: true)
        window.orderFrontRegardless()
        panel = window
    }

    private func makePanel(frame: NSRect) -> ClipPastePanel {
        let window = ClipPastePanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel],
                                    backing: .buffered, defer: false)
        window.isFloatingPanel = true
        window.level = .floating
        window.hidesOnDeactivate = false
        window.backgroundColor = .clear
        window.isOpaque = false
        window.hasShadow = true
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .canJoinAllApplications, .ignoresCycle]
        window.contentView = FirstClickHostingView(rootView: ClipPasteList(rows: rows) { [weak self] item in
            self?.cancel(item.session, item.job)
        })
        return window
    }
}

@MainActor @Observable
private final class ClipPasteRows {
    var items: [ClipPasteTracker.Item] = []
}

private struct ClipPasteList: View {
    let rows: ClipPasteRows
    let cancel: (ClipPasteTracker.Item) -> Void

    var body: some View {
        VStack(spacing: 0) {
            ForEach(rows.items) { item in
                ClipPasteRow(item: item) { cancel(item) }
                    .frame(height: SoleilTheme.clipPasteNoticeRowHeight)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .frame(width: SoleilTheme.clipPasteNoticeWidth)
        .soleilGlass(in: RoundedRectangle(cornerRadius: SoleilTheme.cardCornerRadius))
    }
}

private struct ClipPasteRow: View {
    let item: ClipPasteTracker.Item
    let cancel: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.title3)
                .foregroundStyle(tint)
                .frame(width: 22)
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.callout.weight(.semibold))
                    .lineLimit(1)
                    .truncationMode(.middle)
                // Without a size from Windows there is nothing to fill; the count says enough
                if item.state == .running, let fraction = item.fraction {
                    ProgressView(value: fraction).controlSize(.small)
                }
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if item.state == .running {
                Button(action: cancel) {
                    Image(systemName: "xmark.circle.fill")
                        .font(.title3)
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .help("取消这次粘贴")
                .accessibilityLabel("取消粘贴")
            }
        }
    }

    private var icon: String {
        switch item.state {
        case .running: return "doc.on.clipboard"
        case .done: return "checkmark.circle.fill"
        case .failed: return "exclamationmark.triangle.fill"
        case .cancelled: return "xmark.circle"
        }
    }

    private var tint: Color {
        switch item.state {
        case .running: return .accentColor
        case .done: return .green
        case .failed: return .orange
        case .cancelled: return .secondary
        }
    }

    private var title: String {
        switch item.state {
        case .running: return "正在粘贴 \(item.name)"
        case .done: return "已粘贴 \(item.name)"
        case .failed: return "没有粘贴完 \(item.name)"
        case .cancelled: return "已取消粘贴 \(item.name)"
        }
    }

    private var detail: String {
        let source = "来自 \(item.sessionName)"
        switch item.state {
        case .running:
            let read = Self.bytes(item.bytes)
            return item.total > 0 ? "\(read) / \(Self.bytes(item.total)) · \(source)" : "已接收 \(read) · \(source)"
        case .done:
            return "\(Self.bytes(item.bytes)) · \(source)"
        case .failed:
            return "远端没有送完文件内容 · \(source)"
        case .cancelled:
            return source
        }
    }

    private static let byteFormatter: ByteCountFormatter = {
        let formatter = ByteCountFormatter()
        formatter.countStyle = .file
        formatter.allowsNonnumericFormatting = false
        return formatter
    }()

    private static func bytes(_ count: UInt64) -> String {
        byteFormatter.string(fromByteCount: Int64(clamping: count))
    }
}

/// The panel never becomes key, so the cancel button has to take the first click.
private final class FirstClickHostingView<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

private final class ClipPastePanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}
