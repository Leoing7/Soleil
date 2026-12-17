import SoleilCore
import SwiftUI

struct PerformanceGraphSections: View {
    private struct Plot: Identifiable {
        let title: String
        let unit: String
        let series: [PerformanceSeries]
        let style: PerformanceChart.Style
        let readings: [(String, PerformanceMetricKey, Double)]
        var channelDirection: PerformanceSeries.ChannelDirection?
        var wifiSpikes: [WiFiRTTSpike] = []
        var id: String { title }
    }

    private struct PlotRequest: Equatable {
        let range: ClosedRange<Date>
        let sampleCount: Int
        let firstSample: Date?
        let lastSample: Date?
        let stackBandwidth: Bool
    }

    let timeline: PerformanceTimeline
    let range: ClosedRange<Date>
    let selection: Date?
    let stackBandwidth: Bool
    let tunnel: Bool
    let onHover: (Date?) -> Void

    @State private var plots: [Plot] = []
    @State private var chartEvents: [MetricsEvent] = []
    /// Shown in the reading row when nothing is selected.
    @State private var latest: PerformanceMeasurement?

    var body: some View {
        let request = PlotRequest(range: range, sampleCount: timeline.measurements.count,
                                  firstSample: timeline.measurements.first?.sample.time,
                                  lastSample: timeline.measurements.last?.sample.time, stackBandwidth: stackBandwidth)
        let selected = selection.flatMap { timeline.measurement(nearest: $0) }
        return VStack(spacing: SoleilTheme.monitorSpacing) {
            ForEach(plots) { plot in
                GroupBox {
                    PerformanceChart(title: plot.title, unit: plot.unit, series: plot.series, range: range,
                                     selection: selection, events: chartEvents, style: plot.style,
                                     wifiSpikes: plot.wifiSpikes, onHover: onHover)
                    // Always one line, so hovering or new samples never change the chart's height.
                    reading(plot, selected ?? latest)
                }
            }
        }
        .onChange(of: request, initial: true) { _, _ in
            let points = timeline.measurements(in: range)
            plots = makePlots(points)
            latest = points.last
            chartEvents = timeline.events.filter { range.contains($0.time) }
        }
        .onChange(of: timeline.events.count) { _, _ in
            chartEvents = timeline.events.filter { range.contains($0.time) }
        }
    }

    private func reading(_ plot: Plot, _ selected: PerformanceMeasurement?) -> some View {
        var text: [String] = []
        if let selected { text = readings(plot, selected) }
        return Text(text.isEmpty ? " " : text.joined(separator: "    "))
            .font(SoleilTheme.monospaced)
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .truncationMode(.tail)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func readings(_ plot: Plot, _ selected: PerformanceMeasurement) -> [String] {
        let text: [String]
        if let direction = plot.channelDirection, let interval = selected.engineInterval {
            text = (selected.sample.engine?.ch ?? [:]).sorted { $0.key < $1.key }.compactMap { name, bytes in
                guard bytes.count == 2 else { return nil }
                return name + " " + PerformanceFormat.metric(Double(bytes[direction.rawValue]) * 8 / interval / 1e6)
            }
        } else {
            text = plot.readings.map { title, key, scale in
                title + " " + PerformanceFormat.metric(selected.values[key].map { $0 * scale })
            }
        }
        return text
    }

    private func makePlots(_ points: ArraySlice<PerformanceMeasurement>) -> [Plot] {
        func plot(_ title: String, _ unit: String, _ metrics: [(String, PerformanceMetricKey, Double)],
                  style: PerformanceChart.Style = .lines, spread: PerformanceMetricKey? = nil,
                  wifiSpikes: [WiFiRTTSpike] = []) -> Plot {
            let series = metrics.map { name, key, scale in
                PerformanceSeries(name, key, points: points, scale: scale, spread: spread, sumBuckets: style == .bars)
            }
            return Plot(title: title, unit: unit, series: series, style: style, readings: metrics, wifiSpikes: wifiSpikes)
        }

        let memoryScale = 1.0 / (1024 * 1024)
        var result = [
            plot("帧率", "fps", [("解码", .decodedFPS, 1), ("显示", .presentedFPS, 1)]),
            plot("解码与显示耗时", "ms", [("解码 p50", .decodeP50Ms, 1), ("解码 p95", .decodeP95Ms, 1),
                                      ("显示 p50", .presentP50Ms, 1), ("显示 p95", .presentP95Ms, 1)]),
        ]
        if stackBandwidth {
            let channels = Set(points.flatMap { $0.sample.engine?.ch?.keys.map { $0 } ?? [] })
            for direction in [PerformanceSeries.ChannelDirection.received, .sent] {
                let series = channels.sorted().map { PerformanceSeries(channel: $0, direction: direction, points: points) }
                result.append(Plot(title: direction == .received ? "下行通道带宽" : "上行通道带宽",
                                   unit: "Mbit/s", series: series, style: .stacked, readings: [],
                                   channelDirection: direction))
            }
        }
        let wifiSpikes = WiFiJitter.detect(in: points.map(\.sample))?.spikes ?? []
        result += [
            plot("带宽", "Mbit/s", [("下行", .downloadMbps, 1), ("上行", .uploadMbps, 1)]),
            plot("延迟与抖动", "ms", [("RTT", .rttMs, 1)], spread: .rttVariationMs, wifiSpikes: wifiSpikes),
            plot(tunnel ? "回环 TCP 重传" : "TCP 重传", "包", [("重传", .retransmits, 1)], style: .bars),
            plot("CPU", "%", [("引擎", .engineCPUPercent, 1), ("SSH", .sshCPUPercent, 1),
                              ("远程主机", .remoteCPUPercent, 1)]),
            plot("内存", "MiB", [("引擎", .engineMemoryBytes, memoryScale),
                                 ("SSH", .sshMemoryBytes, memoryScale)]),
            plot("远程负载", "", [("负载均值", .remoteLoad, 1)]),
        ]
        if points.contains(where: { $0.sample.network?.interfaceType == "wifi" }) {
            result += [
                plot("Wi-Fi 信号", "dBm", [("信号", .wifiSignalDbm, 1), ("噪声", .wifiNoiseDbm, 1)]),
                plot("Wi-Fi 发送速率", "Mbit/s", [("发送速率", .wifiTransmitMbps, 1)]),
            ]
        }
        return result
    }
}
