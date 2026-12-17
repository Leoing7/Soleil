import AppKit
import Darwin
import SoleilCore
import SwiftUI

struct DiagnosticExportView: View {
    let profile: ConnectionProfile
    let session: MetricsSessionReference?
    let logURL: URL?
    let store: MetricsStore
    var snapshot: SessionMetricsSnapshot? = nil

    @Environment(\.dismiss) private var dismiss
    @State private var hideAddresses = true
    @State private var work: Task<Void, Never>?
    @State private var errorMessage: String?

    var body: some View {
        VStack(alignment: .leading) {
            Text("导出诊断包").font(.headline)
            Toggle("隐藏地址和用户名", isOn: $hideAddresses)
                .disabled(work != nil)
            if let errorMessage {
                Label(errorMessage, systemImage: "exclamationmark.circle")
                    .foregroundStyle(SoleilTheme.danger)
            }
            HStack {
                if work != nil { ProgressView().controlSize(.small) }
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("导出", action: startExport).keyboardShortcut(.defaultAction).disabled(work != nil)
                    .help("保存到“下载”文件夹")
            }
        }
        .padding()
        .onDisappear { work?.cancel() }
    }

    private func startExport() {
        errorMessage = nil
        let redact = hideAddresses
        let metadata = Self.metadata()
        let executable = metadata.engineSource == .bundled ? AppSettings.engineLocator().bundledExecutableURL : nil
        work = Task {
            defer { work = nil }
            do {
                guard let destination = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
                else { throw DiagnosticArchiveError.destination }
                let reference = session ?? snapshot?.session
                let summaries = await store.history(for: profile.id)
                let summary = summaries.first { $0.id == reference?.id }
                var records: [MetricsRecord] = []
                if let reference { records = await store.records(for: reference.id) }
                if records.isEmpty, let snapshot, snapshot.session.id == reference?.id { records = snapshot.recentRecords }
                let sshLog = logURL?.deletingPathExtension().appendingPathExtension("tunnel.log")
                let input = DiagnosticArchiveInput(profile: profile, session: reference, summary: summary,
                    records: records, logURL: logURL, tunnelLogURL: sshLog, bundledEngineURL: executable, metadata: metadata)
                let archive = try await DiagnosticsArchive.export(input, to: destination, hideAddresses: redact)
                guard !Task.isCancelled else { return }
                NSWorkspace.shared.activateFileViewerSelecting([archive])
                dismiss()
            } catch {
                if !Task.isCancelled { errorMessage = "无法导出诊断包。请检查“下载”文件夹的访问权限和可用空间。" }
            }
        }
    }

    private static func metadata() -> DiagnosticArchiveMetadata {
        let bundle = Bundle.main
        let helper = bundle.bundleURL.appendingPathComponent("Contents/Helpers", isDirectory: true)
            .appendingPathComponent(EngineLocator.helperAppName, isDirectory: true)
        let engine = Bundle(url: helper)
        var length = 0
        var model = ""
        if sysctlbyname("hw.model", nil, &length, nil, 0) == 0, (1...64).contains(length) {
            var bytes = [CChar](repeating: 0, count: length)
            if sysctlbyname("hw.model", &bytes, &length, nil, 0) == 0 {
                model = String(decoding: bytes.prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), as: UTF8.self)
            }
        }
        return DiagnosticArchiveMetadata(appVersion: bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "",
            engineVersion: AppSettings.engineSource == .bundled
                ? engine?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "" : "",
            appCommit: bundle.object(forInfoDictionaryKey: "SoleilCommit") as? String,
            engineCommit: engine?.object(forInfoDictionaryKey: "FreeRDPCommit") as? String,
            model: model, engineSource: AppSettings.engineSource,
            retentionDays: AppSettings.metricsRetentionDays, reachabilityEnabled: AppSettings.showsDeviceReachability)
    }
}

struct DiagnosticFindingsView: View {
    let findings: [DiagnosticFinding]

    var body: some View {
        VStack(alignment: .leading) {
            if findings.isEmpty {
                Text("所选时段未触发诊断规则。")
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            ForEach(findings) { finding in
                VStack(alignment: .leading) {
                    Label(finding.title, systemImage: finding.severity == .note ? "info.circle" : "exclamationmark.triangle")
                        .font(.subheadline.bold())
                        .foregroundStyle(finding.severity == .critical ? SoleilTheme.danger : .primary)
                    Text(finding.detail).textSelection(.enabled)
                    Text(finding.suggestion)
                        .foregroundStyle(SoleilTheme.secondaryText)
                    if finding.id == .wifiJitter,
                       let url = URL(string: "x-apple.systempreferences:com.apple.AirDrop-Handoff-Settings.extension") {
                        Link("打开隔空投送与接力设置", destination: url)
                    }
                    if !finding.evidence.isEmpty {
                        Text(finding.evidence.prefix(3).map { $0.formatted(date: .omitted, time: .standard) }
                            .joined(separator: "、"))
                            .foregroundStyle(SoleilTheme.secondaryText)
                    }
                }
                .font(.caption)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
