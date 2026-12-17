import Foundation
import SoleilCore
import SwiftUI

struct PublishedAppImportView: View {
    let profile: ConnectionProfile
    var disabled = false
    let onAdd: ([RemoteApp]) -> Void

    @State private var isChoosing = false
    @State private var candidates: [RemoteApp] = []
    @State private var issues: [String] = []

    private var installed: Set<String> {
        Set(profile.remoteApps.map { $0.trimmed.program.lowercased() })
    }

    private var pending: [RemoteApp] {
        candidates.filter { !installed.contains($0.program.lowercased()) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("从 .rdp 文件添加已发布的程序")
                .font(.headline)
            Text("选择这台服务器或管理员提供的 .rdp 文件。只添加程序的名称和发布别名。")
                .font(.callout)
                .foregroundStyle(SoleilTheme.secondaryText)
                .fixedSize(horizontal: false, vertical: true)
            Button("选择 .rdp 文件…") { isChoosing = true }
                .disabled(disabled)
            if !candidates.isEmpty {
                List(candidates) { app in
                    StartAppRow(app: StartApp(name: app.displayName, appID: app.program),
                                added: installed.contains(app.program.lowercased()), problem: nil,
                                disabled: disabled) { onAdd([app]) }
                }
                .frame(minHeight: 58, idealHeight: min(CGFloat(candidates.count) * 42, 178), maxHeight: 178)
                if pending.count > 1 {
                    Button("添加全部 \(pending.count) 项") { onAdd(pending) }
                        .disabled(disabled)
                }
            }
            ForEach(Array(issues.enumerated()), id: \.offset) { _, issue in
                Text(issue)
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(2)
            }
            DisclosureGroup("从 Windows 桌面查看开始菜单") {
                ManualStartAppListView()
            }
        }
        .fileImporter(isPresented: $isChoosing, allowedContentTypes: [LibraryFiles.rdpType],
                      allowsMultipleSelection: true, onCompletion: load)
        .onChange(of: profile.endpoint) {
            candidates = []
            issues = []
        }
    }

    private func load(_ result: Result<[URL], Error>) {
        switch result {
        case .failure:
            issues = ["无法读取所选文件。"]
        case .success(let files):
            var seen = Set<String>()
            var accepted: [RemoteApp] = []
            var rejected: [String] = []
            for url in files {
                do {
                    guard url.isFileURL, url.pathExtension.lowercased() == "rdp" else { continue }
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    guard try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
                        rejected.append("\(url.lastPathComponent)：无法读取所选文件。")
                        continue
                    }
                    let handle = try FileHandle(forReadingFrom: url)
                    defer { try? handle.close() }
                    let limit = 256 * 1024
                    let data = try handle.read(upToCount: limit + 1) ?? Data()
                    guard data.count <= limit else {
                        rejected.append("\(url.lastPathComponent)：文件太大。")
                        continue
                    }
                    let app = try PublishedAppImport.app(from: RDPFile.parse(data), for: profile)
                    if seen.insert(app.program.lowercased()).inserted { accepted.append(app) }
                } catch let failure as PublishedAppImport.Failure {
                    rejected.append("\(url.lastPathComponent)：\(failure.errorDescription ?? "无法导入。")")
                } catch {
                    rejected.append("\(url.lastPathComponent)：无法读取所选文件。")
                }
            }
            candidates = accepted.sorted { $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending }
            issues = Array(rejected.prefix(4))
            if rejected.count > 4 { issues.append("另有 \(rejected.count - 4) 个文件无法导入。") }
            if candidates.isEmpty && issues.isEmpty && !files.isEmpty {
                issues = ["所选文件没有可添加的远程程序。"]
            }
        }
    }
}

private struct ManualStartAppListView: View {
    @State private var text = ""
    @State private var filter = ""
    @State private var apps: [StartApp]?
    @State private var issue: String?

    private static let command = "Get-StartApps | Select-Object Name,AppID | ConvertTo-Json"

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("在 Windows 的普通桌面中打开 PowerShell，运行下面的命令，再将输出粘贴到这里。")
                .font(.callout)
            Text(Self.command)
                .font(.system(.caption, design: .monospaced))
                .textSelection(.enabled)
            Text("开始菜单清单仅供查看。要加入设备，请选择服务器发布的 .rdp 文件。")
                .font(.caption)
                .foregroundStyle(SoleilTheme.secondaryText)
            TextEditor(text: $text)
                .font(.system(.caption, design: .monospaced))
                .frame(height: 62)
                .border(.secondary.opacity(0.4))
                .accessibilityLabel("Windows 开始菜单 JSON")
            Button("读取清单", action: read)
                .disabled(text.isEmpty)
            if let issue {
                Text(issue)
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            if let apps {
                if apps.isEmpty {
                    Text("清单没有程序。")
                        .font(.caption)
                        .foregroundStyle(SoleilTheme.secondaryText)
                } else {
                    TextField("搜索开始菜单", text: $filter)
                    let visible = apps.filter {
                        filter.isEmpty || $0.name.localizedStandardContains(filter) || $0.appID.localizedStandardContains(filter)
                    }
                    List(visible) { app in
                        StartAppRow(app: app, added: false, problem: "仅查看") {}
                    }
                    .frame(minHeight: 58, idealHeight: min(CGFloat(visible.count) * 42, 170), maxHeight: 170)
                }
            }
        }
        .padding(.top, 6)
    }

    private func read() {
        do {
            apps = try ManualStartAppList.parse(text)
            filter = ""
            issue = nil
            text = ""
        } catch {
            apps = nil
            issue = error.errorDescription
        }
    }
}
