import SoleilCore
import SwiftUI

struct ConnectionSpeedTestView: View {
    let profile: ConnectionProfile
    let store: MetricsStore
    let context: (ConnectionProfile, Route?) -> SpeedTestContext
    let onApply: ((QualityRecommendation, UUID?) -> Void)?

    @Environment(\.dismiss) private var dismiss
    @State private var routeID: UUID?
    @State private var destination: UUID?
    @State private var result: ConnectionSpeedTestResult?
    @State private var work: Task<Void, Never>?
    @State private var historyFailed = false
    @State private var login: PendingLogin?

    init(profile: ConnectionProfile, store: MetricsStore,
         context: @escaping (ConnectionProfile, Route?) -> SpeedTestContext = { _, _ in SpeedTestContext() },
         onApply: ((QualityRecommendation, UUID?) -> Void)? = nil) {
        self.profile = profile
        self.store = store
        self.context = context
        self.onApply = onApply
        let selected = profile.routes.first { $0.enabled && $0.id == profile.preferredRouteID }
            ?? profile.routes.first(where: \.enabled)
        _routeID = State(initialValue: selected?.id)
        _destination = State(initialValue: selected?.id)
    }

    private var routes: [Route] { profile.routes.filter(\.enabled) }
    private var route: Route? { routes.first { $0.id == routeID } }

    var body: some View {
        VStack(alignment: .leading) {
            Text("测速并推荐").font(.headline)
            Form {
                if !routes.isEmpty {
                    Picker("测速路线", selection: $routeID) {
                        ForEach(routes) { route in
                            Text(routeTitle(route)).tag(Optional(route.id))
                        }
                    }
                    .disabled(work != nil)
                }
                if let result { results(result) }
            }
            .formStyle(.grouped)
            HStack {
                if work != nil { ProgressView("正在测速…").controlSize(.small) }
                Spacer()
                Button("关闭") { dismiss() }.keyboardShortcut(.cancelAction)
                Button(result == nil ? "开始测速" : "重新测速", action: start).disabled(work != nil)
                if let result, let recommendation = QualityAdvisor.recommend(result.measurement), let onApply {
                    Button("应用") {
                        onApply(recommendation, destination)
                        dismiss()
                    }
                    .keyboardShortcut(.defaultAction)
                    .disabled(work != nil || changes(recommendation).isEmpty)
                }
            }
        }
        .padding()
        .frame(width: SoleilTheme.editorSize.width, height: SoleilTheme.editorSize.height)
        .onChange(of: routeID) {
            result = nil
            destination = routeID
            historyFailed = false
        }
        .sheet(item: $login) { pending in
            SpeedTestPasswordSheet(target: pending.target) { value in
                login = nil
                let credential = value.flatMap { SpeedTestSSHCredential(password: $0, for: pending.profile) }
                perform(profile: pending.profile, routeID: pending.routeID,
                        context: SpeedTestContext(autoDetect: pending.autoDetect), credential: credential)
            }
        }
        .onDisappear { work?.cancel() }
    }

    @ViewBuilder
    private func results(_ result: ConnectionSpeedTestResult) -> some View {
        Section("测量结果") {
            let value = result.measurement
            LabeledContent("延迟", value: SpeedTestFormat.quantity(value.rttMilliseconds, unit: "ms"))
            LabeledContent("抖动（p90 − p10）", value: SpeedTestFormat.quantity(value.latency?.jitterMilliseconds, unit: "ms"))
            if let latency = value.latency {
                LabeledContent("TCP 建连失败", value: "\(latency.failures) / \(latency.attempts)（近似）")
            }
            LabeledContent("下行", value: SpeedTestFormat.quantity(value.downloadMbps, unit: "Mbit/s"))
            LabeledContent("上行", value: SpeedTestFormat.quantity(value.uploadMbps, unit: "Mbit/s"))
            if let detail = result.bandwidthAvailability.detail {
                Text(detail).foregroundStyle(SoleilTheme.secondaryText).font(.caption)
            }
            if historyFailed {
                Text("测速结果未能写入连接历史。").foregroundStyle(SoleilTheme.warning).font(.caption)
            }
        }
        Section("推荐画质") {
            if let recommendation = QualityAdvisor.recommend(result.measurement) {
                Text(recommendation.rationale)
                if let route, onApply != nil {
                    Picker("应用到", selection: $destination) {
                        Text("整个连接").tag(UUID?.none)
                        Text(routeTitle(route)).tag(Optional(route.id))
                    }
                }
                let differences = changes(recommendation)
                if differences.isEmpty {
                    Text("当前设置已与推荐一致。").foregroundStyle(SoleilTheme.secondaryText)
                } else {
                    ForEach(differences, id: \.label) { difference in
                        VStack(alignment: .leading) {
                            LabeledContent(difference.label, value: "\(difference.from) → \(difference.to)")
                            Text(recommendation.reason(for: difference.setting))
                                .font(.caption).foregroundStyle(SoleilTheme.secondaryText)
                        }
                    }
                }
            } else {
                Text("测量数据不足，暂时无法推荐画质。").foregroundStyle(SoleilTheme.secondaryText)
            }
        }
    }

    private func start() {
        let route = self.route
        let resolved = route?.applying(to: profile) ?? profile
        let available = context(resolved, route)
        if ConnectionSpeedTest.needsSSHPassword(profile: resolved, controlPath: available.controlPath),
           let target = SpeedTestSSHCredential.loginTarget(for: resolved) {
            login = PendingLogin(profile: resolved, routeID: route?.id, target: target, autoDetect: available.autoDetect)
            return
        }
        perform(profile: resolved, routeID: route?.id, context: available, credential: nil)
    }

    private func perform(profile resolved: ConnectionProfile, routeID: UUID?, context available: SpeedTestContext,
                         credential: SpeedTestSSHCredential?) {
        result = nil
        historyFailed = false
        work = Task {
            defer { work = nil }
            let tested = await ConnectionSpeedTest.measure(profile: resolved, controlPath: available.controlPath,
                                                            autoDetect: available.autoDetect, sshCredential: credential)
            guard !Task.isCancelled else { return }
            result = tested
            let record = SpeedTestHistoryRecord(profileID: profile.id, routeID: routeID, measurement: tested.measurement)
            do {
                try await store.recordSpeedTest(record, maximumAge: Double(AppSettings.metricsRetentionDays) * 86400)
            } catch {
                historyFailed = true
            }
        }
    }

    private struct Difference {
        let setting: QualityRecommendation.Setting
        let label: String
        let from: String
        let to: String
    }

    private struct PendingLogin: Identifiable {
        let id = UUID()
        let profile: ConnectionProfile
        let routeID: UUID?
        let target: String
        let autoDetect: EngineAutoDetect?
    }

    private func changes(_ recommendation: QualityRecommendation) -> [Difference] {
        let current = profile.routes.first { $0.id == destination }?.applying(to: profile) ?? profile
        var proposed = current
        recommendation.overrides.apply(to: &proposed)
        let before = current.display
        let after = proposed.display
        let previousNetwork = current.experience
        let nextNetwork = proposed.experience
        func toggle(_ value: Bool) -> String { value ? "开" : "关" }
        func resolution(_ profile: ConnectionProfile) -> String {
            profile.display.windowMode == .fullscreen || profile.resolution.mode == .matchScreen
                ? "跟随屏幕" : "\(profile.resolution.width)×\(profile.resolution.height)"
        }
        return [
            Difference(setting: .windowMode, label: "窗口模式", from: before.windowMode.title, to: after.windowMode.title),
            Difference(setting: .resolution, label: "分辨率", from: resolution(current), to: resolution(proposed)),
            Difference(setting: .pixelDensity, label: "清晰度", from: before.pixelDensity.title, to: after.pixelDensity.title),
            Difference(setting: .codec, label: "编码", from: before.codec.title, to: after.codec.title),
            Difference(setting: .network, label: "网络类型", from: previousNetwork.network.title, to: nextNetwork.network.title),
            Difference(setting: .dynamicResolution, label: "动态分辨率",
                       from: toggle(before.pixelDensity == .retina && before.dynamicResolution),
                       to: toggle(after.pixelDensity == .retina && after.dynamicResolution)),
            Difference(setting: .visualEffects, label: "视觉效果",
                       from: previousNetwork.visualEffects.preset.title, to: nextNetwork.visualEffects.preset.title),
            Difference(setting: .sound, label: "播放声音", from: current.devices.sound.title, to: proposed.devices.sound.title),
            Difference(setting: .camera, label: "摄像头", from: toggle(current.devices.camera), to: toggle(proposed.devices.camera)),
        ].filter { $0.from != $0.to }
    }

    private func routeTitle(_ route: Route) -> String {
        route.name.isEmpty ? route.mode.title : route.name
    }
}

private struct SpeedTestPasswordSheet: View {
    let target: String
    let onContinue: (String?) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var password = ""
    @FocusState private var editing: Bool

    var body: some View {
        VStack(alignment: .leading) {
            Text("登录 SSH 服务器").font(.headline)
            Text(target).foregroundStyle(SoleilTheme.secondaryText)
            SecureField("SSH 密码", text: $password).focused($editing)
            HStack {
                Button("取消") {
                    password = ""
                    dismiss()
                }
                .keyboardShortcut(.cancelAction)
                Spacer()
                Button("跳过 SSH 带宽") {
                    password = ""
                    onContinue(nil)
                }
                Button("继续测速") {
                    let value = password
                    password = ""
                    onContinue(value)
                }
                .keyboardShortcut(.defaultAction)
                .disabled(password.isEmpty || password.utf8.contains(0) ||
                          password.rangeOfCharacter(from: .newlines) != nil)
            }
        }
        .padding()
        .onAppear { editing = true }
        .onDisappear { password = "" }
    }
}

enum SpeedTestFormat {
    static func quantity(_ value: Double?, unit: String) -> String {
        guard let value else { return "暂无" }
        return value.formatted(.number.precision(.fractionLength(0...1))) + " " + unit
    }

    static func summary(_ measurement: ConnectionSpeedMeasurement) -> String {
        ["延迟 " + quantity(measurement.rttMilliseconds, unit: "ms"),
         "下行 " + quantity(measurement.downloadMbps, unit: "Mbit/s")]
            .joined(separator: " · ")
    }
}
