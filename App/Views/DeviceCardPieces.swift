import SoleilCore
import SwiftUI

/// Frame rate and latency of a running session, from its latest metrics records.
struct LiveRates: Equatable {
    var fps: Double?
    var rttMs: Double?
    var rttIsPreconnection: Bool
    /// "到跳板 18 ms · 会话 TCP 1 ms", for the tooltip.
    var rttDetail: String?

    init?(snapshot: SessionMetricsSnapshot?) {
        guard let snapshot, snapshot.endedAt == nil else { return nil }
        let timeline = PerformanceTimeline(records: Array(snapshot.recentRecords.suffix(6)),
                                           nominalInterval: snapshot.session.troubleshooting ? 0.25 : 1)
        guard let measurement = timeline.measurements.last else { return nil }
        fps = measurement.values[.presentedFPS]
        let liveRTT = measurement.values[.rttMs]
        let preconnection = measurement.sample.preconnectionLatency
        rttIsPreconnection = liveRTT == nil && preconnection != nil
        rttMs = liveRTT ?? preconnection.map { Double($0.milliseconds) }
        rttDetail = liveRTT == nil ? nil
            : [measurement.rttSource?.explanation, measurement.roundTripDetail].compactMap { $0 }.joined(separator: "：")
        if fps == nil && rttMs == nil { return nil }
    }
}

enum ElapsedFormat {
    /// "0:07", "12:30", "1:02:03".
    static func clock(from start: Date, to end: Date) -> String {
        let seconds = max(0, Int(end.timeIntervalSince(start)))
        let hours = seconds / 3600, minutes = seconds / 60 % 60, rest = seconds % 60
        return hours > 0 ? String(format: "%d:%02d:%02d", hours, minutes, rest)
                         : String(format: "%d:%02d", minutes, rest)
    }
}

/// "✓ ✓ ◌ ○  正在连接远程桌面   0:07", with every step in the tooltip.
struct ConnectionStepsLine: View {
    let progress: ConnectionProgress

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            HStack(spacing: 5) {
                HStack(spacing: 2) {
                    ForEach(progress.steps) { step in
                        if step == progress.current {
                            HandshakeDots(dotSize: 2.5, spacing: 1.2).frame(width: 10, height: 10)
                        } else {
                            Image(systemName: progress.isDone(step) ? "checkmark.circle.fill" : "circle")
                                .font(.system(size: 9))
                                .foregroundStyle(progress.isDone(step) ? SoleilTheme.statusColor(.connected)
                                                                        : SoleilTheme.secondaryText)
                        }
                    }
                }
                Text(title(at: context.date))
                    .foregroundStyle(SoleilTheme.statusColor(.connecting))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(ElapsedFormat.clock(from: progress.startedAt, to: context.date))
                    .monospacedDigit()
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("第 \(progress.number) 步，共 \(progress.steps.count) 步：\(title(at: context.date))")
        }
        .help(stepsHelp)
    }

    private func title(at date: Date) -> String {
        guard progress.detail == nil, let deadline = progress.wakeDeadline else { return progress.title }
        let remaining = max(0, Int(ceil(deadline.timeIntervalSince(date))))
        return "正在唤醒（剩余 \(remaining) 秒）"
    }

    private var stepsHelp: String {
        progress.steps.map { step in
            let mark = progress.isDone(step) ? "✓" : step == progress.current ? "…" : "  "
            return "\(mark) \(step.title)"
        }.joined(separator: "\n")
    }
}

/// "● 已连接 1:02:03 · 60 fps · 8 ms".
struct ConnectedLine: View {
    let status: SessionStatus
    let since: Date?
    let rates: LiveRates?
    var usesPowerQuality = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            HStack(spacing: 4) {
                if status == .connected {
                    // A session that has just connected draws its check once, then settles into the dot.
                    ConnectedMark(color: SoleilTheme.statusColor(status),
                                  playsIntro: since.map { Date().timeIntervalSince($0) < 1.5 } ?? false)
                } else {
                    Circle().fill(SoleilTheme.statusColor(status)).frame(width: 7, height: 7)
                }
                Text(status.title).foregroundStyle(SoleilTheme.statusColor(status))
                if let since {
                    Text(ElapsedFormat.clock(from: since, to: context.date)).monospacedDigit()
                }
                if let fps = rates?.fps { Text("· \(Int(fps.rounded())) fps").monospacedDigit() }
                if let rates, let rtt = rates.rttMs {
                    Text("· \(Int(rtt.rounded())) ms" + (rates.rttIsPreconnection ? "（连接前）" : "")).monospacedDigit()
                        .help(rates.rttDetail ?? (rates.rttIsPreconnection ? "连接前测得的延迟" : ""))
                }
                if usesPowerQuality { Text("· 省电画质") }
            }
            .lineLimit(1)
        }
    }
}

/// "上次连接：2小时前", or "尚未连接".
struct LastConnectedLine: View {
    let date: Date?
    /// Off in the table, whose column header already says 上次连接.
    var labeled = true

    var body: some View {
        if let date {
            TimelineView(.periodic(from: .now, by: 60)) { _ in
                if labeled {
                    Text("上次连接：\(date, format: .relative(presentation: .named))")
                } else {
                    Text(date, format: .relative(presentation: .named))
                }
            }
        } else {
            Text(labeled ? "尚未连接" : "—")
        }
    }
}

/// The route's name (or "SSH") in front of the address.
struct RouteTag: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .overlay(Capsule().strokeBorder(SoleilTheme.secondaryText.opacity(0.6), lineWidth: 1))
            .fixedSize()
    }
}

/// The menu of several selected devices.
struct DeviceBatchMenuItems: View {
    let ids: [UUID]
    let status: (UUID) -> SessionStatus?
    let actions: DeviceActions

    var body: some View {
        let idle = ids.filter { status($0) == nil }
        let running = ids.filter { status($0) != nil }
        let wakeable = ids.filter(actions.canWake)
        Button(idle.isEmpty ? "连接" : "连接 \(idle.count) 台设备") { actions.connectMany(idle) }
            .disabled(idle.isEmpty)
        Button(wakeable.isEmpty ? "唤醒" : "唤醒 \(wakeable.count) 台设备") { actions.wakeMany(wakeable) }
            .disabled(wakeable.isEmpty)
        if !running.isEmpty {
            Button("断开 \(running.count) 台设备") { running.forEach(actions.disconnect) }
        }
        Divider()
        Button("删除 \(ids.count) 台设备…", role: .destructive) { actions.deleteMany(ids) }
            .disabled(!running.isEmpty)
    }
}
