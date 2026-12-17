import Foundation
import SoleilCore
import Network
import Observation
import OSLog

/// Wi-Fi low-latency mode (设置 › 连接 › Wi-Fi 低延迟): keeps `awdl0` down while a remote session runs
/// over Wi-Fi, and brings it back up when the last session ends, the setting goes off, Soleil quits,
/// or on the next launch after a crash.
@MainActor
@Observable
final class AWDLLowLatencyController {
    static let shared = AWDLLowLatencyController()

    /// The sudoers rule is in place.
    private(set) var installed = false
    /// Soleil holds `awdl0` down right now.
    private(set) var holdingDown = false
    private(set) var onWiFi = false
    private(set) var sessionActive = false
    private(set) var lastError: String?
    /// An administrator prompt is open.
    private(set) var authorizing = false

    var enabled: Bool { UserDefaults.standard.bool(forKey: AppSettingsKey.awdlLowLatency) }

    @ObservationIgnored private var hasActiveSession: () -> Bool = { false }
    @ObservationIgnored private var timer: Timer?
    @ObservationIgnored private let monitor = NWPathMonitor()
    @ObservationIgnored private var running = false
    @ObservationIgnored private var retryAfter: ContinuousClock.Instant?
    @ObservationIgnored private let log = Logger(subsystem: "io.github.leoing7.soleil", category: "AWDL")

    /// Survives a crash, so the next launch restores the interface.
    private static let markerKey = "awdlDisabledBySoleil"
    private var disabledByUs: Bool {
        get { UserDefaults.standard.bool(forKey: Self.markerKey) }
        set { UserDefaults.standard.set(newValue, forKey: Self.markerKey) }
    }

    func start(hasActiveSession: @escaping () -> Bool) {
        self.hasActiveSession = hasActiveSession
        refreshInstalled()
        monitor.pathUpdateHandler = { [weak self] path in
            let wifi = path.status == .satisfied && path.usesInterfaceType(.wifi)
            Task { @MainActor in
                self?.onWiFi = wifi
                self?.tick()
            }
        }
        monitor.start(queue: DispatchQueue(label: "io.github.leoing7.soleil.awdl-path", qos: .utility))
        timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
        tick()
    }

    /// Checks the state and brings `awdl0` down or up as needed. Cheap: reads the interface list.
    func tick() {
        sessionActive = hasActiveSession()
        let up = AWDLLowLatency.interfaceIsUp()
        holdingDown = disabledByUs && up == false
        guard !running else { return }
        if let retryAfter, ContinuousClock.now < retryAfter { return }
        let action = AWDLLowLatency.action(enabled: enabled, ready: installed, sessionActive: sessionActive,
                                           onWiFi: onWiFi, awdlUp: up, disabledByUs: disabledByUs)
        guard let arguments = AWDLLowLatency.ifconfigArguments(action) else { return }
        running = true
        Task {
            let result = await Self.run(AWDLLowLatency.sudoPath, ["-n", AWDLLowLatency.ifconfigPath] + arguments)
            running = false
            switch (action, result.status) {
            case (.disable, 0):
                disabledByUs = true
                lastError = nil
                retryAfter = nil
                log.info("awdl0 down for a remote session over Wi-Fi")
            case (.restore, 0):
                disabledByUs = false
                lastError = nil
                retryAfter = nil
                log.info("awdl0 restored")
            case (.restore, _) where !installed:
                // The rule is gone; macOS brings the interface back itself when something needs it.
                disabledByUs = false
            default:
                lastError = "没有权限切换 AWDL，请在设置里重新授权。"
                retryAfter = .now + .seconds(30)
                refreshInstalled()
                log.error("ifconfig awdl0 \(arguments.last ?? "", privacy: .public) failed: \(result.status)")
            }
            tick()
        }
    }

    /// Synchronous, for quitting: bring `awdl0` back if Soleil took it down.
    func restoreBeforeQuit() {
        guard disabledByUs else { return }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: AWDLLowLatency.sudoPath)
        process.arguments = ["-n", AWDLLowLatency.ifconfigPath] + (AWDLLowLatency.ifconfigArguments(.restore) ?? [])
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return }
        process.waitUntilExit()
        if process.terminationStatus == 0 { disabledByUs = false }
    }

    /// Installs the sudoers rule behind the system's administrator prompt. True when it is in place.
    func authorize() async -> Bool {
        guard !authorizing else { return false }
        guard let rule = AWDLLowLatency.sudoersRule(user: NSUserName()) else {
            lastError = "这个账户名不能用于授权。"
            return false
        }
        authorizing = true
        defer { authorizing = false }
        let ok = await runAsAdministrator(AWDLLowLatency.installScript(rule: rule))
        refreshInstalled()
        if ok, installed { lastError = nil }
        tick()
        return ok && installed
    }

    /// Removes the rule and leaves `awdl0` up.
    func removeAuthorization() async {
        guard !authorizing else { return }
        authorizing = true
        defer { authorizing = false }
        if await runAsAdministrator(AWDLLowLatency.uninstallScript) {
            disabledByUs = false
            lastError = nil
        }
        refreshInstalled()
        tick()
    }

    private func refreshInstalled() {
        installed = FileManager.default.fileExists(atPath: AWDLLowLatency.sudoersPath)
    }

    private func runAsAdministrator(_ script: String) async -> Bool {
        let result = await Self.run("/usr/bin/osascript", ["-e", AWDLLowLatency.administratorAppleScript(script)])
        if result.status == 0 { return true }
        // -128: the user cancelled the prompt.
        if !result.error.contains("-128") {
            lastError = "授权没有完成。"
            log.error("administrator script failed: \(result.status)")
        }
        return false
    }

    private nonisolated static func run(_ path: String, _ arguments: [String]) async -> (status: Int32, error: String) {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: path)
                process.arguments = arguments
                let errors = Pipe()
                process.standardOutput = FileHandle.nullDevice
                process.standardError = errors
                do {
                    try process.run()
                } catch {
                    continuation.resume(returning: (-1, error.localizedDescription))
                    return
                }
                let data = errors.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                continuation.resume(returning: (process.terminationStatus, String(decoding: data, as: UTF8.self)))
            }
        }
    }
}
