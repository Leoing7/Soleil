import AppKit
import Charts
import SoleilCore
import Observation
import SwiftUI

@MainActor
@Observable
final class PerformanceHUD {
    private let coordinator: SessionCoordinator
    private var panels: [UUID: HUDPanel] = [:]

    init(coordinator: SessionCoordinator) {
        self.coordinator = coordinator
    }

    func isVisible(for profileID: UUID) -> Bool { panels[profileID]?.isVisible == true }

    func toggle(for profileID: UUID) {
        if panels[profileID] != nil {
            hide(profileID)
            return
        }
        guard let session = coordinator.metrics.snapshot(for: profileID), session.endedAt == nil else { return }
        let size = HUDContent.size(
            pixelWarning: session.pixelAlignment?.needsCorrection == true,
            powerNotice: coordinator.powerQualityReconnectNotice(for: profileID) != nil
        )
        let panel = HUDPanel(contentRect: NSRect(origin: .zero, size: size),
                             styleMask: [.borderless, .nonactivatingPanel],
                             backing: .buffered, defer: false)
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .canJoinAllApplications, .ignoresCycle]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.isReleasedWhenClosed = false
        panel.contentView = HUDHostingView(rootView: HUDContent(
            coordinator: coordinator, profileID: profileID, sessionID: session.session.id,
            sizeChanged: { [weak panel] nextSize in
                guard let panel else { return }
                let frame = panel.frame
                guard frame.size != nextSize else { return }
                panel.setFrame(NSRect(x: frame.minX, y: frame.maxY - nextSize.height,
                                      width: nextSize.width, height: nextSize.height), display: true)
            },
            close: { [weak self] in self?.hide(profileID) }
        ))
        let cursor = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { $0.frame.contains(cursor) } ?? NSScreen.main
        if let saved = Self.savedTopLeft,
           NSScreen.screens.contains(where: { $0.visibleFrame.contains(saved) }) {
            let offset = CGFloat(panels.count % 4) * SoleilTheme.hudCascade
            panel.setFrameTopLeftPoint(NSPoint(x: saved.x + offset, y: saved.y - offset))
        } else if let frame = screen?.visibleFrame {
            let distance = SoleilTheme.monitorSpacing + CGFloat(panels.count % 4) * SoleilTheme.hudCascade
            panel.setFrameOrigin(NSPoint(x: frame.maxX - size.width - distance,
                                         y: frame.maxY - size.height - distance))
        }
        panels[profileID] = panel
        panel.orderFrontRegardless()
        moveObservers[profileID] = NotificationCenter.default.addObserver(
            forName: NSWindow.didMoveNotification, object: panel, queue: .main) { [weak panel] _ in
            MainActor.assumeIsolated {
                guard let panel else { return }
                Self.savedTopLeft = NSPoint(x: panel.frame.minX, y: panel.frame.maxY)
            }
        }
    }

    @ObservationIgnored private var moveObservers: [UUID: NSObjectProtocol] = [:]

    /// Where the user last dragged a floating window (its top-left corner, in screen coordinates).
    private static var savedTopLeft: NSPoint? {
        get {
            let defaults = UserDefaults.standard
            guard defaults.object(forKey: "hudTopLeftX") != nil else { return nil }
            return NSPoint(x: defaults.double(forKey: "hudTopLeftX"), y: defaults.double(forKey: "hudTopLeftY"))
        }
        set {
            UserDefaults.standard.set(newValue?.x, forKey: "hudTopLeftX")
            UserDefaults.standard.set(newValue?.y, forKey: "hudTopLeftY")
        }
    }

    private func hide(_ profileID: UUID) {
        guard let panel = panels.removeValue(forKey: profileID) else { return }
        if let observer = moveObservers.removeValue(forKey: profileID) {
            NotificationCenter.default.removeObserver(observer)
        }
        panel.orderOut(nil)
    }
}

/// Lets AppKit move the panel from areas SwiftUI doesn't claim; the content's `WindowDragGesture` covers the rest.
private final class HUDHostingView<Content: View>: NSHostingView<Content> {
    override var mouseDownCanMoveWindow: Bool { true }
}

private final class HUDPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private struct HUDContent: View {
    let coordinator: SessionCoordinator
    let profileID: UUID
    let sizeChanged: (CGSize) -> Void
    let close: () -> Void
    /// The session shown. Changing quality reconnects as a new session; the HUD moves on to it.
    @State private var sessionID: UUID

    init(coordinator: SessionCoordinator, profileID: UUID, sessionID: UUID,
         sizeChanged: @escaping (CGSize) -> Void, close: @escaping () -> Void) {
        self.coordinator = coordinator
        self.profileID = profileID
        self.sizeChanged = sizeChanged
        self.close = close
        _sessionID = State(initialValue: sessionID)
    }

    private var snapshot: SessionMetricsSnapshot? {
        let current = coordinator.metrics.snapshot(for: profileID)
        return current?.session.id == sessionID ? current : nil
    }

    private struct Lifecycle: Equatable {
        let latestSession: UUID?
        let latestLive: Bool
        let shownEnded: Bool
        let switchingQuality: Bool
    }

    static func size(pixelWarning: Bool, powerNotice: Bool) -> CGSize {
        var size = SoleilTheme.hudSize(pixelWarning: pixelWarning)
        if powerNotice { size.height += SoleilTheme.hudPowerNoticeHeight }
        return size
    }

    var body: some View {
        let records = snapshot?.recentRecords.suffix(240) ?? []
        let nominal = snapshot?.session.troubleshooting == true ? 0.25 : 1
        let timeline = PerformanceTimeline(records: Array(records), nominalInterval: nominal)
        let end = timeline.measurements.last?.sample.time ?? .now
        let recent = timeline.measurements(in: end.addingTimeInterval(-60)...end)
        let alignment = snapshot?.pixelAlignment
        let hasPixelWarning = alignment?.needsCorrection == true
        let hasPowerNotice = coordinator.powerQualityReconnectNotice(for: profileID) != nil
        let size = Self.size(pixelWarning: hasPixelWarning, powerNotice: hasPowerNotice)
        let name = coordinator.activeLaunchProfile(for: profileID)?.name ?? "性能"
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Circle().fill(snapshot == nil ? Color.secondary : Color.green).frame(width: 7, height: 7)
                Text(name).font(.callout.weight(.semibold)).lineLimit(1)
                if let transport = Self.transport(in: records) {
                    Text(transport)
                        .font(.caption2.weight(.semibold).monospaced())
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(.white.opacity(0.12), in: Capsule())
                }
                if coordinator.usesPowerQuality(for: profileID) {
                    Text("省电画质").font(.caption2).foregroundStyle(.secondary)
                }
                Spacer(minLength: 4)
                SessionQualityMenu(coordinator: coordinator, profileID: profileID)
                    .controlSize(.mini)
                    .fixedSize()
                Button("隐藏悬浮窗", systemImage: "xmark.circle.fill", action: close)
                    .buttonStyle(.plain).labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
                    .help("隐藏悬浮窗")
            }
            Grid(horizontalSpacing: 8, verticalSpacing: 8) {
                GridRow {
                    indicator("帧率", "fps", key: .presentedFPS, color: .blue, samples: recent)
                    indicator("延迟", "ms", key: .rttMs, color: .orange, samples: recent)
                }
                GridRow {
                    indicator("下行", "Mb/s", key: .downloadMbps, color: .green, samples: recent)
                    indicator("引擎 CPU", "%", key: .engineCPUPercent, color: .purple, samples: recent)
                }
            }
            if let input = coordinator.inputStatus(for: profileID), snapshot != nil {
                Text(input.title)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .help(input.detail)
                    .accessibilityLabel(input.detail)
            }
            if let alignment, hasPixelWarning {
                PixelAlignmentNotice(alignment: alignment, compact: true, repair: {
                    guard snapshot?.endedAt == nil, snapshot != nil else { return }
                    coordinator.runControl(.pixelAlign, for: profileID)
                }, canRepair: coordinator.canControl(profileID))
            }
            SessionPowerQualityNotice(coordinator: coordinator, profileID: profileID)
        }
        .padding(12)
        .frame(width: size.width, height: size.height, alignment: .top)
        .soleilGlass(in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(.white.opacity(0.1)))
        // Drag anywhere outside the buttons to move the panel, even while Soleil isn't active.
        .contentShape(RoundedRectangle(cornerRadius: 14))
        .gesture(WindowDragGesture())
        .allowsWindowActivationEvents(true)
        .environment(\.colorScheme, .dark)
        .onChange(of: lifecycle, initial: true) { _, state in
            if let latest = state.latestSession, latest != sessionID, state.latestLive {
                sessionID = latest
            } else if state.shownEnded && !state.switchingQuality {
                close()
            }
        }
        .onChange(of: size) { _, newSize in
            sizeChanged(newSize)
        }
    }

    private var lifecycle: Lifecycle {
        let latest = coordinator.metrics.snapshot(for: profileID)
        return Lifecycle(latestSession: latest?.session.id, latestLive: latest != nil && latest?.endedAt == nil,
                         shownEnded: snapshot == nil || snapshot?.endedAt != nil,
                         switchingQuality: coordinator.status(of: profileID) == .switchingQuality)
    }

    /// Latest transport the engine reported (`transport` in its stats lines).
    static func transport(in records: some BidirectionalCollection<MetricsRecord>) -> String? {
        for record in records.reversed() {
            guard case .sample(let sample) = record, let value = sample.engine?.transport else { continue }
            switch value {
            case "udp": return "UDP"
            case "tcp": return "TCP"
            default: return nil
            }
        }
        return nil
    }

    private func indicator(_ name: String, _ unit: String, key: PerformanceMetricKey, color: Color,
                           samples: ArraySlice<PerformanceMeasurement>) -> some View {
        let series = PerformanceSeries(name, key, points: samples)
        let latest = samples.last
        let liveValue = latest?.values[key]
        let before = key == .rttMs && liveValue == nil ? latest?.sample.preconnectionLatency : nil
        let value = liveValue ?? before.map { Double($0.milliseconds) }
        let source = key == .rttMs && before == nil ? latest?.rttSource : nil
        return VStack(alignment: .leading, spacing: 2) {
            Text(before != nil ? "连接前延迟" : source.map { "\(name) · \($0.label)" } ?? name)
                .font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                .help(source.map { $0.explanation + "。" + (latest?.roundTripDetail ?? "") } ?? "")
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(PerformanceFormat.metric(value))
                    .font(.title3.monospacedDigit().weight(.semibold))
                    .contentTransition(.numericText())
                Text(unit).font(.caption2).foregroundStyle(.secondary)
            }
            .lineLimit(1)
            .minimumScaleFactor(0.7)
            Chart(series.points) { point in
                AreaMark(x: .value("时间", point.time), y: .value(name, point.value),
                         series: .value("采样段", point.segment))
                    .foregroundStyle(LinearGradient(colors: [color.opacity(0.35), color.opacity(0)],
                                                    startPoint: .top, endPoint: .bottom))
                LineMark(x: .value("时间", point.time), y: .value(name, point.value),
                         series: .value("采样段", point.segment))
                    .foregroundStyle(color)
                    .lineStyle(StrokeStyle(lineWidth: 1.5))
            }
            .chartXAxis(.hidden)
            .chartYAxis(.hidden)
            .chartLegend(.hidden)
            .frame(height: SoleilTheme.hudChartHeight)
            .accessibilityHidden(true)
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 9))
        .accessibilityElement(children: .combine)
    }
}
