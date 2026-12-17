import Charts
import SoleilCore
import SwiftUI

typealias PerformanceMetricKey = MetricsSessionSummary.MetricKey

enum PerformanceFormat {
    static func metric(_ value: Double?, unit: String = "") -> String {
        guard let value, value.isFinite else { return "—" }
        return value.formatted(.number.precision(.fractionLength(0...1))) + (unit.isEmpty ? "" : " " + unit)
    }

    static func bytes(_ amount: Double) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(clamping: UInt64(min(max(amount, 0), Double(Int64.max - 2048)))),
                                  countStyle: .binary)
    }

    static func route(_ route: MetricsSessionReference.Route) -> String {
        switch route {
        case .direct: "直连"
        case .sshTunnel: "SSH 隧道"
        case .jumpHost: "SSH 跳板"
        }
    }

    static func duration(_ seconds: TimeInterval) -> String {
        let duration = Duration.seconds(max(0, seconds))
        return duration.formatted(.units(allowed: [.hours, .minutes, .seconds], width: .abbreviated,
                                         maximumUnitCount: 2))
    }
}

extension MetricsEvent.Kind {
    var monitorTitle: String {
        switch self {
        case .connecting: "正在连接"
        case .connected: "已连接"
        case .reconnecting: "正在重连"
        case .reconnected: "已恢复连接"
        case .disconnected: "已断开"
        case .tunnelRestart: "SSH 隧道重建"
        case .networkChange: "网络变化"
        case .sleep: "本机睡眠"
        case .wake: "本机唤醒"
        case .marker: "手动标记"
        case .warning: "引擎警告"
        case .error: "引擎错误"
        case .autodetect: "服务端网络检测"
        }
    }

    var monitorIcon: String {
        switch self {
        case .connecting, .connected: "link"
        case .reconnecting, .reconnected, .tunnelRestart: "arrow.clockwise"
        case .disconnected: "link.badge.plus"
        case .networkChange: "network"
        case .sleep: "moon"
        case .wake: "sun.max"
        case .marker: "flag.fill"
        case .warning: "exclamationmark.triangle"
        case .error: "xmark.circle"
        case .autodetect: "speedometer"
        }
    }

    @MainActor var monitorColor: Color {
        switch self {
        case .error, .disconnected: SoleilTheme.danger
        case .warning, .reconnecting, .tunnelRestart: SoleilTheme.warning
        case .marker: SoleilTheme.accent
        default: SoleilTheme.secondaryText
        }
    }
}

struct PerformanceSeries: Identifiable {
    enum ChannelDirection: Int { case received, sent }

    struct Point: Identifiable {
        let id: Int
        let time: Date
        let value: Double
        var lower: Double? = nil
        var upper: Double? = nil
        var segment: Int = 0
    }

    let title: String
    let points: [Point]
    var id: String { title }

    init(_ title: String, _ key: PerformanceMetricKey, points: ArraySlice<PerformanceMeasurement>,
         scale: Double = 1, spread: PerformanceMetricKey? = nil, sumBuckets: Bool = false) {
        self.title = title
        var segment = 0
        var last: Date?
        let raw = points.enumerated().compactMap { index, measurement -> Point? in
            guard let value = measurement.values[key] else {
                last = nil
                return nil
            }
            let time = measurement.sample.time
            if last.map({ time.timeIntervalSince($0) > 4 }) ?? true { segment += 1 }
            last = time
            let variance = spread.flatMap { measurement.values[$0] }
            return Point(id: index, time: time, value: value * scale, lower: variance.map { max(0, value - $0) },
                         upper: variance.map { value + $0 }, segment: segment)
        }
        self.points = Self.reduced(raw, sumBuckets: sumBuckets)
    }

    init(channel: String, direction: ChannelDirection, points: ArraySlice<PerformanceMeasurement>) {
        title = channel
        let raw = points.enumerated().compactMap { index, measurement -> Point? in
            guard let channels = measurement.sample.engine?.ch, let interval = measurement.engineInterval else {
                return nil
            }
            let bytes = channels[channel] ?? [0, 0]
            guard bytes.count == 2 else { return nil }
            return Point(id: index, time: measurement.sample.time,
                         value: Double(bytes[direction.rawValue]) * 8 / 1e6 / interval)
        }
        let strideSize = max(1, (raw.count + SoleilTheme.monitorChartPointBudget - 1) / SoleilTheme.monitorChartPointBudget)
        self.points = stride(from: 0, to: raw.count, by: strideSize).map { raw[$0] }
    }

    private static func reduced(_ points: [Point], sumBuckets: Bool) -> [Point] {
        let budget = SoleilTheme.monitorChartPointBudget
        guard points.count > budget else { return points }
        let groupSize = max(2, (points.count * 2 + budget - 1) / budget)
        return stride(from: 0, to: points.count, by: groupSize).flatMap { offset -> [Point] in
            let bucket = points[offset..<min(offset + groupSize, points.count)]
            guard let min = bucket.min(by: { $0.value < $1.value }),
                  let max = bucket.max(by: { $0.value < $1.value }) else { return [] }
            if sumBuckets, let last = bucket.last {
                return [Point(id: last.id, time: last.time, value: bucket.reduce(0) { $0 + $1.value })]
            }
            return min.id == max.id ? [min] : [min, max].sorted { $0.id < $1.id }
        }
    }
}

struct PerformanceChart: View {
    enum Style { case lines, stacked, bars }

    let title: String
    let unit: String
    let series: [PerformanceSeries]
    let range: ClosedRange<Date>
    let selection: Date?
    let events: [MetricsEvent]
    var style: Style = .lines
    var wifiSpikes: [WiFiRTTSpike] = []
    var onHover: (Date?) -> Void

    private var visibleSeries: [PerformanceSeries] { series.filter { !$0.points.isEmpty } }
    private var selectedEvents: [MetricsEvent] {
        let budget = SoleilTheme.monitorChartEventBudget
        let strideSize = max(1, (events.count + budget - 1) / budget)
        return stride(from: 0, to: events.count, by: strideSize).map { events[$0] }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: SoleilTheme.monitorCompactSpacing) {
            // The spike key sits in the title row, so it never changes the chart's height.
            HStack(alignment: .firstTextBaseline) {
                Text(unit.isEmpty ? title : "\(title)（\(unit)）")
                    .font(.subheadline.weight(.semibold))
                Spacer(minLength: 0)
                if !wifiSpikes.isEmpty {
                    Label("Wi-Fi 延迟尖峰", systemImage: "circle.fill")
                        .font(.caption2)
                        .foregroundStyle(SoleilTheme.warning)
                }
            }
            if visibleSeries.isEmpty && events.isEmpty {
                // Same height as a chart, so a chart that gets its first sample doesn't push the rest down.
                Text("暂无数据").foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: SoleilTheme.monitorChartHeight,
                           maxHeight: SoleilTheme.monitorChartHeight)
            } else {
                chart
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var chart: some View {
        Chart {
            ForEach(visibleSeries) { series in
                ForEach(series.points) { point in
                    marks(for: point, series: series)
                }
            }
            ForEach(Array(selectedEvents.enumerated()), id: \.offset) { _, event in
                RuleMark(x: .value("事件", event.time))
                    .foregroundStyle(event.kind.monitorColor.opacity(0.6))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    .annotation(position: .top, overflowResolution: .init(x: .fit, y: .fit)) {
                        Image(systemName: event.kind.monitorIcon)
                            .font(.caption2).foregroundStyle(event.kind.monitorColor)
                            .accessibilityLabel(event.kind.monitorTitle)
                    }
            }
            ForEach(Array(wifiSpikes.suffix(SoleilTheme.monitorChartEventBudget)), id: \.time) { point in
                PointMark(x: .value("Wi-Fi 尖峰", point.time), y: .value("RTT", point.rttMs))
                    .foregroundStyle(SoleilTheme.warning)
            }
            if let selection, range.contains(selection) {
                RuleMark(x: .value("当前时间", selection))
                    .foregroundStyle(SoleilTheme.monitorCursor)
            }
        }
        .chartXScale(domain: range)
        .chartXAxis {
            AxisMarks(values: .automatic(desiredCount: 5)) {
                AxisGridLine()
                AxisTick()
                AxisValueLabel(format: .dateTime.hour().minute().second())
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { value in
                AxisGridLine()
                AxisTick()
                AxisValueLabel {
                    Text(PerformanceFormat.metric(value.as(Double.self)))
                        .frame(width: SoleilTheme.monitorAxisLabelWidth, alignment: .trailing)
                }
            }
        }
        .chartForegroundStyleScale(domain: visibleSeries.map(\.title),
            range: visibleSeries.indices.map { SoleilTheme.monitorPalette[$0 % SoleilTheme.monitorPalette.count] })
        // By declared series, so the plot area doesn't jump when a second series gets its first point.
        .chartLegend(series.count > 1 ? .visible : .hidden)
        .chartOverlay { proxy in
            GeometryReader { geometry in
                Rectangle()
                    .fill(.clear)
                    .contentShape(Rectangle())
                    .onContinuousHover { phase in
                        switch phase {
                        case .active(let location):
                            guard let plotFrame = proxy.plotFrame,
                                  geometry[plotFrame].contains(location) else {
                                onHover(nil)
                                return
                            }
                            onHover(proxy.value(atX: location.x - geometry[plotFrame].minX, as: Date.self))
                        case .ended:
                            onHover(nil)
                        }
                    }
            }
        }
        .frame(height: SoleilTheme.monitorChartHeight)
    }

    @ChartContentBuilder
    private func marks(for point: PerformanceSeries.Point, series: PerformanceSeries) -> some ChartContent {
        switch style {
        case .lines:
            if let lower = point.lower, let upper = point.upper {
                AreaMark(x: .value("时间", point.time), yStart: .value("最低", lower), yEnd: .value("最高", upper))
                    .foregroundStyle(SoleilTheme.accent.opacity(0.18))
            }
            if series.points.count == 1 {
                PointMark(x: .value("时间", point.time), y: .value(unit, point.value))
                    .foregroundStyle(by: .value("指标", series.title))
            } else {
                LineMark(x: .value("时间", point.time), y: .value(unit, point.value),
                         series: .value("采样段", "\(series.title)-\(point.segment)"))
                    .foregroundStyle(by: .value("指标", series.title))
            }
        case .stacked:
            AreaMark(x: .value("时间", point.time), y: .value(unit, point.value), stacking: .standard)
                .foregroundStyle(by: .value("通道", series.title))
        case .bars:
            BarMark(x: .value("时间", point.time), y: .value(unit, point.value))
                .foregroundStyle(by: .value("指标", series.title))
        }
    }
}
