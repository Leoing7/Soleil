import AppKit
import SoleilCore
import SwiftUI

/// The main window: one sidebar for both device lists and the SSH tools, the chosen page beside it.
struct MainWindowView: View {
    let appDelegate: AppDelegate
    @AppStorage(MainPage.settingsKey) private var page: MainPage = .devices
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        NavigationSplitView {
            MainSidebar(appDelegate: appDelegate, page: $page)
                .navigationSplitViewColumnWidth(min: 190, ideal: 220, max: 300)
        } detail: {
            Group {
                switch page {
                case .devices:
                    ContentView(library: appDelegate.library, coordinator: appDelegate.coordinator,
                                fileBrowsers: appDelegate.fileBrowsers, reachability: appDelegate.reachability,
                                sshAlias: { id in
                                    appDelegate.library.profile(id: id).flatMap { appDelegate.sshTool.host(for: $0)?.alias }
                                },
                                openTerminal: { appDelegate.terminals.open($0) })
                case .sshHosts:
                    SSHHostsPage(model: appDelegate.sshTool, actions: sshActions)
                case let tool:
                    appDelegate.sshPages[tool] ?? AnyView(ContentUnavailableView(tool.title, systemImage: tool.symbol))
                }
            }
            .id(page)
            .modifier(PageEntrance())
            .background(SoleilTheme.canvasBackground)
        }
        // Each page shows its own title in its header.
        .toolbar(removing: .title)
        .onAppear(perform: configure)
        // Device sheets (editor, password, diagnostics) and quick connect live on the device page.
        .onChange(of: appDelegate.coordinator.activeSheet != nil) { _, shown in
            if shown { page = .devices }
        }
        .onChange(of: appDelegate.quickConnect.isPresented) { _, shown in
            if shown { page = .devices }
        }
    }

    private var sshActions: SSHToolActions {
        SSHToolActions(
            openTerminal: { appDelegate.terminals.open($0) },
            openFiles: { alias in appDelegate.openSSHFiles(alias, path: nil) },
            connectDevice: { id in appDelegate.coordinator.connect(id) })
    }

    private func configure() {
        let open = openWindow
        let coordinator = appDelegate.coordinator
        coordinator.openDeviceWindow = { open(id: AppDelegate.mainWindowID) }
        let showSettings = openSettings
        coordinator.openSettings = { showSettings() }
        coordinator.openSessionFileWindow = { open(id: AppDelegate.filesWindowID, value: $0) }
        appDelegate.remoteHosts.openWindow = { open(id: AppDelegate.hostWindowID, value: $0) }
        appDelegate.remoteAppScans.openWindow = { open(id: AppDelegate.remoteAppScanWindowID, value: $0) }
        appDelegate.macAppScans.openWindow = { open(id: AppDelegate.macAppScanWindowID, value: $0) }
        coordinator.openPerformanceMonitor = { [weak coordinator] id in
            let destination = coordinator?.metrics.snapshot(for: id).map {
                PerformanceDestination.session(profileID: id, sessionID: $0.session.id)
            } ?? .history(profileID: id)
            open(id: AppDelegate.performanceWindowID, value: destination)
        }
        appDelegate.terminals.showWindow = { id in open(id: AppDelegate.terminalWindowID, value: id) }
        appDelegate.showSSHFilesWindow = { alias in
            open(id: AppDelegate.sshFilesWindowID, value: SSHFileWindowKey(alias: alias))
        }
        appDelegate.showSSHFileWindowKey = { key in open(id: AppDelegate.sshFilesWindowID, value: key) }
        LogWindows.open = { target in open(id: AppDelegate.logWindowID, value: target) }
        appDelegate.terminals.openRemotePath = { alias, path in appDelegate.openSSHFiles(alias, path: path) }
    }
}

/// The SFTP browser of an SSH host, sharing the host's login.
/// Which SSH file window: a host's first (`window` nil) or another one of it.
struct SSHFileWindowKey: Codable, Hashable {
    let alias: String
    var window: UUID?
}

struct SSHFileBrowserWindow: View {
    let key: SSHFileWindowKey
    let tool: SSHToolModel
    let browsers: FileBrowsers
    let terminals: TerminalWorkspace
    @Environment(\.openWindow) private var openWindow
    @AppStorage(MainPage.settingsKey) private var page: MainPage = .devices
    @State private var startPath: String?

    private var alias: String { key.alias }

    var body: some View {
        let model = browsers.model(for: tool.fileID(alias), window: key.window)
        FileBrowserView(model: model, profile: tool.fileProfile(id: tool.fileID(alias))) {
            page = .sshHosts
            openWindow(id: AppDelegate.mainWindowID)
        } onTerminal: {
            terminals.open(alias)
        } onNewWindow: {
            openWindow(id: AppDelegate.sshFilesWindowID, value: SSHFileWindowKey(alias: alias, window: UUID()))
        }
        .onAppear {
            tool.connection(alias).retain()
            tool.openFileWindows[alias, default: []].append(key)
            // A new window starts in the folder the host's first window shows.
            if key.window != nil, model.path.isEmpty {
                let first = browsers.model(for: tool.fileID(alias)).path
                if !first.isEmpty { startPath = first }
            }
        }
        .onDisappear {
            tool.existingConnection(alias)?.release()
            if let index = tool.openFileWindows[alias]?.firstIndex(of: key) {
                tool.openFileWindows[alias]?.remove(at: index)
            }
            if let window = key.window { browsers.releaseExtraWindow(window) }
        }
        .onChange(of: model.phase == .ready, initial: true) { _, ready in
            guard ready else { return }
            if key.window == nil, let path = tool.pendingFilePaths.removeValue(forKey: alias) {
                model.open(path)
            } else if let path = startPath {
                startPath = nil
                model.open(path)
            }
        }
        .onChange(of: tool.pendingFilePaths[alias]) { _, path in
            if let path, model.phase == .ready, key.window == nil {
                tool.pendingFilePaths[alias] = nil
                model.open(path)
            }
        }
    }
}
