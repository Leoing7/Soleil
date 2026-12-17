import AppKit
import Foundation
import SoleilCore
import Observation
import OSLog
import UniformTypeIdentifiers

/// Device backups (JSON, never passwords) and Microsoft `.rdp` files.
@Observable
@MainActor
final class LibraryFiles {
    static let rdpType = UTType(importedAs: "com.microsoft.rdp", conformingTo: .data)

    @ObservationIgnored private let library: DeviceListViewModel
    @ObservationIgnored private let coordinator: SessionCoordinator
    @ObservationIgnored private var openedDocuments: [(document: OpenedRDPDocument, trustedFinder: Bool)] = []
    @ObservationIgnored private var handlingDocuments = false
    private let logger = Logger(subsystem: "io.github.leoing7.soleil", category: "RDPDocument")

    init(library: DeviceListViewModel, coordinator: SessionCoordinator) {
        self.library = library
        self.coordinator = coordinator
    }

    // MARK: Backups

    func exportBackup() {
        let profiles = library.snapshot.profiles
        guard !profiles.isEmpty else {
            inform("还没有可以备份的设备。")
            return
        }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.json]
        let day = Date().formatted(.iso8601.year().month().day())
        panel.nameFieldStringValue = "Soleil 设备 \(day).json"
        panel.message = "备份 \(profiles.count) 台设备，不含密码"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            try ConnectionLibrary(profiles: profiles).encoded(includingDeletions: false).write(to: url, options: [.atomic])
        } catch {
            inform("无法写入备份：\(error.localizedDescription)")
        }
    }

    func importBackup() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        panel.message = "选择 Soleil 导出的设备备份（.json）"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let incoming: [ConnectionProfile]
        do {
            incoming = try ConnectionLibrary.decode(Data(contentsOf: url)).profiles
        } catch let error as ConnectionStoreError {
            inform(error.errorDescription ?? "无法读取备份。")
            return
        } catch {
            inform("这个文件不是 Soleil 的设备备份：\(error.localizedDescription)")
            return
        }
        let plan = ConnectionLibrary.importPlan(current: library.snapshot.profiles, incoming: incoming)
        var imported = plan.added
        var replaced = 0, copies = 0, kept = 0
        var remembered: ConnectionLibrary.Resolution?
        for conflict in plan.conflicts {
            let resolution = remembered ?? ask(conflict, remaining: plan.conflicts.count, remember: &remembered)
            guard let resolution else { break }
            switch resolution {
            case .useIncoming:
                imported.append(conflict.incoming)
                replaced += 1
            case .keepBoth:
                var copy = ConnectionLibrary.copy(of: conflict.incoming)
                library.copyIcon(from: conflict.incoming, to: &copy)
                imported.append(copy)
                copies += 1
            case .keepCurrent:
                kept += 1
            }
        }
        library.applyImport(imported)
        var summary = ["新增 \(plan.added.count) 台"]
        if replaced > 0 { summary.append("替换 \(replaced) 台") }
        if copies > 0 { summary.append("另存 \(copies) 台") }
        if kept + plan.unchanged.count > 0 { summary.append("保留现有 \(kept + plan.unchanged.count) 台") }
        inform("已导入备份：" + summary.joined(separator: "，") + "。密码没有包含在备份里，第一次连接时会询问。",
               title: "导入完成")
    }

    /// nil: stop asking and skip the remaining conflicts.
    private func ask(_ conflict: ConnectionLibrary.Conflict, remaining: Int,
                     remember: inout ConnectionLibrary.Resolution?) -> ConnectionLibrary.Resolution? {
        let alert = NSAlert()
        alert.messageText = "“\(conflict.current.name)”已经存在"
        let incoming = conflict.incoming
        alert.informativeText = "备份里的版本：\(incoming.name)，\(incoming.username.isEmpty ? "" : incoming.username + "@")"
            + "\(incoming.endpoint)" + (incoming.modifiedAt.map { "，修改于 \($0.formatted(date: .abbreviated, time: .shortened))" } ?? "")
            + "\n这台 Mac 上的版本：\(conflict.current.name)，\(conflict.current.endpoint)"
            + (conflict.current.modifiedAt.map { "，修改于 \($0.formatted(date: .abbreviated, time: .shortened))" } ?? "")
        alert.addButton(withTitle: "用备份里的")
        alert.addButton(withTitle: "保留现有的")
        alert.addButton(withTitle: "两个都保留")
        alert.addButton(withTitle: "停止导入冲突项")
        if remaining > 1 {
            alert.showsSuppressionButton = true
            alert.suppressionButton?.title = "其余冲突也这样处理"
        }
        let resolution: ConnectionLibrary.Resolution?
        switch alert.runModal() {
        case .alertFirstButtonReturn: resolution = .useIncoming
        case .alertSecondButtonReturn: resolution = .keepCurrent
        case .alertThirdButtonReturn: resolution = .keepBoth
        default: return nil
        }
        if alert.suppressionButton?.state == .on { remember = resolution }
        return resolution
    }

    // MARK: .rdp files

    func openRDP(_ documents: [OpenedRDPDocument], trustedFinder: Bool) {
        openedDocuments.append(contentsOf: documents.map { ($0, trustedFinder) })
        guard !handlingDocuments else { return }
        handlingDocuments = true
        defer { handlingDocuments = false }

        var approved: [RDPFileConnection] = []
        while !openedDocuments.isEmpty {
            let (document, fromFinder) = openedDocuments.removeFirst()
            switch document.result {
            case .success(let request) where request.app != nil && !BetaFeatures.remotePrograms:
                inform("这个 RDP 文件打开的是远程程序，Mac 版暂不支持。", title: "无法打开 RDP 文件")
            case .success(var request):
                logger.debug("RDP document ignored \(request.ignoredFieldCount, privacy: .public) fields")
                if !fromFinder || request.profile.username.isEmpty {
                    guard let username = confirmOpen(request) else { continue }
                    request.setUsernameIfMissing(username)
                }
                approved.append(request)
            case .failure(let error):
                let detail = (error as? OpenedRDPDocument.DocumentError)?.errorDescription
                    ?? "请检查远程电脑地址、用户名和远程程序设置。"
                inform(detail, title: "无法打开 RDP 文件")
            }
        }
        coordinator.openFileConnections(approved)
    }

    private func confirmOpen(_ request: RDPFileConnection) -> String? {
        let alert = NSAlert()
        alert.messageText = request.app == nil ? "连接远程桌面？" : "打开远程程序？"
        var details = ["地址：\(request.profile.endpoint)"]
        let username = request.profile.username
        if !username.isEmpty { details.append("用户：\(username)") }
        alert.informativeText = details.joined(separator: "\n")
        alert.addButton(withTitle: request.app == nil ? "连接" : "打开")
        alert.addButton(withTitle: "取消")
        let missingUser = username.isEmpty
        let width: CGFloat = 400
        let programHeight: CGFloat = request.app == nil ? 0 : 116
        let usernameHeight: CGFloat = missingUser ? 34 : 0
        let accessory = NSView(frame: NSRect(x: 0, y: 0, width: width, height: programHeight + usernameHeight))
        let field = NSTextField(frame: NSRect(x: 0, y: programHeight + 4, width: width, height: 24))
        if missingUser {
            field.placeholderString = "用户名"
            field.setAccessibilityLabel("用户名")
            accessory.addSubview(field)
        }
        if let app = request.app {
            let scroll = NSTextView.scrollableTextView()
            scroll.frame = NSRect(x: 0, y: 0, width: width, height: programHeight)
            scroll.borderType = .bezelBorder
            if let text = scroll.documentView as? NSTextView {
                text.isEditable = false
                text.font = .monospacedSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
                text.textContainerInset = NSSize(width: 5, height: 5)
                text.string = "程序：\(app.program)"
                if !app.arguments.isEmpty { text.string += "\n参数：\(app.arguments)" }
            }
            accessory.addSubview(scroll)
        }
        if missingUser || request.app != nil { alert.accessoryView = accessory }
        if missingUser { alert.window.initialFirstResponder = field }
        NSApp.activate()
        while alert.runModal() == .alertFirstButtonReturn {
            if !missingUser { return username }
            let entered = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            if RDPFileConnection.isValidUsername(entered), !entered.isEmpty { return entered }
            field.placeholderString = "请输入有效的用户名"
            field.selectText(nil)
        }
        return nil
    }

    func chooseRDPFiles() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [Self.rdpType]
        panel.allowsMultipleSelection = true
        panel.message = "选择要导入的 .rdp 文件"
        guard panel.runModal() == .OK else { return }
        importRDP(panel.urls)
    }

    /// Explicit import from the device list or file chooser.
    @discardableResult
    func importRDP(_ urls: [URL]) -> Bool {
        let files = urls.filter { $0.isFileURL && $0.pathExtension.lowercased() == "rdp" }
        for url in files { importRDP(url) }
        return !files.isEmpty
    }

    private func importRDP(_ url: URL) {
        let result: RDPFile.Import
        do {
            let data = try Data(contentsOf: url)
            result = try RDPFile.parse(data).importLibraryProfile(name: url.deletingPathExtension().lastPathComponent)
        } catch {
            inform("无法导入“\(url.lastPathComponent)”：\(error.localizedDescription)")
            return
        }
        let profile = result.profile
        let alert = NSAlert()
        alert.messageText = "导入“\(profile.name)”？"
        var lines = ["地址：\(profile.endpoint)"]
        if !profile.username.isEmpty { lines.append("用户：\(profile.username)") }
        if let app = profile.remoteApps.first { lines.append("程序：\(app.program)") }
        logger.debug("RDP import ignored \(result.ignoredKeys.count, privacy: .public) fields")
        if library.profiles.contains(where: { $0.host.caseInsensitiveCompare(profile.host) == .orderedSame
            && $0.port == profile.port && $0.username == profile.username }) {
            lines.append("已经有一台地址和用户相同的设备，导入后会多出一台。")
        }
        alert.informativeText = lines.joined(separator: "\n")
        alert.addButton(withTitle: "导入并连接")
        alert.addButton(withTitle: "导入")
        alert.addButton(withTitle: "取消")
        let response = alert.runModal()
        guard response != .alertThirdButtonReturn else { return }
        library.applyImport([profile])
        if response == .alertFirstButtonReturn { coordinator.connect(profile.id) }
    }

    func exportRDP(_ profileID: UUID) {
        guard let profile = library.profile(id: profileID) else { return }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [Self.rdpType]
        panel.nameFieldStringValue = profile.name.isEmpty ? "远程桌面.rdp" : "\(profile.name).rdp"
        panel.message = profile.tunnel.enabled
            ? "地址为 SSH 服务器一侧的地址，不含密码"
            : "不含密码和路线"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            try RDPFile.exportData(profile).write(to: url, options: [.atomic])
        } catch {
            inform("无法写入 .rdp 文件：\(error.localizedDescription)")
        }
    }

    // MARK: Default app

    /// The app that opens `.rdp` files now.
    static var defaultRDPApplication: URL? {
        NSWorkspace.shared.urlForApplication(toOpen: rdpType)
    }

    private func inform(_ text: String, title: String = "设备列表") {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        alert.runModal()
    }
}
