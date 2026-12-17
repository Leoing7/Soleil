import Foundation

public enum ValidationIssue: Equatable, Hashable, Sendable {
    case emptyName
    case emptyHost
    case invalidHost
    case invalidPort
    case invalidRoute(String)
    case noEnabledRoutes
    case invalidPreferredRoute
    case emptyUsername
    case invalidResolution
    case invalidDesktopScale
    case containsNewline(field: String)
    case extraArguments(String)
    case invalidFolderName(String)
    case duplicateFolderName(String)
    case invalidFolderPath(String)
    case emptySSHHost
    case invalidSSHPort
    case invalidSSHField(String)
    case invalidSSHIdentityFile
    case invalidRemoteProcessName
    case emptyWakeMAC
    case invalidWakeMAC
    case invalidWakeBroadcast
    case invalidWakePort
    case invalidWakeWait
    case invalidRemoteSetting(String)

    public var message: String {
        switch self {
        case .emptyName: return "请填写显示名称"
        case .emptyHost: return "请填写主机地址"
        case .invalidHost: return "主机地址不能包含空格或斜杠"
        case .invalidPort: return "端口必须在 1～65535 之间"
        case .invalidRoute(let reason): return reason
        case .noEnabledRoutes: return "至少启用一条路线"
        case .invalidPreferredRoute: return "请选择一条启用的固定路线"
        case .emptyUsername: return "请填写登录用户名"
        case .invalidResolution:
            return "分辨率宽度需在 \(ResolutionOption.widthRange.lowerBound)～\(ResolutionOption.widthRange.upperBound)，"
                + "高度需在 \(ResolutionOption.heightRange.lowerBound)～\(ResolutionOption.heightRange.upperBound)"
        case .invalidDesktopScale:
            return "桌面缩放需在 \(DisplayOptions.desktopScaleRange.lowerBound)%～\(DisplayOptions.desktopScaleRange.upperBound)% 之间"
        case .containsNewline(let field): return "\(field)不能包含换行"
        case .extraArguments(let reason): return "附加参数有误：\(reason)"
        case .invalidFolderName(let name):
            return "共享文件夹名称“\(name)”无效：只能用英文字母、数字、点、下划线和连字符，最多 \(SharedFolder.maxNameLength) 个字符"
        case .duplicateFolderName(let name): return "共享文件夹名称“\(name)”重复"
        case .invalidFolderPath(let path): return "共享文件夹路径“\(path)”无效：需要完整路径，且不能含逗号"
        case .emptySSHHost: return "请填写 SSH 服务器"
        case .invalidSSHPort: return "SSH 端口必须在 1～65535 之间"
        case .invalidSSHField(let field): return "\(field)不能包含空格，也不能以“-”开头"
        case .invalidSSHIdentityFile: return "请选择私钥文件（完整路径）"
        case .invalidRemoteProcessName: return "远程桌面服务进程名最多 64 个字符，可使用英文字母、数字、点、下划线和连字符，并以字母、数字或下划线开头"
        case .emptyWakeMAC: return "请填写要唤醒设备的 MAC 地址"
        case .invalidWakeMAC: return "MAC 地址格式有误，例如 aa:bb:cc:dd:ee:ff"
        case .invalidWakeBroadcast: return "唤醒广播地址必须是 IPv4 地址，例如 255.255.255.255"
        case .invalidWakePort: return "唤醒 UDP 端口必须在 1～65535 之间"
        case .invalidWakeWait:
            return "唤醒等待时间必须在 \(WakeOptions.waitRange.lowerBound)～\(WakeOptions.waitRange.upperBound) 秒之间"
        case .invalidRemoteSetting(let reason): return reason
        }
    }
}

extension ConnectionProfile {
    /// All problems that must be fixed before the profile can be saved or used.
    public func validationIssues() -> [ValidationIssue] {
        var issues: [ValidationIssue] = []
        let trimmedName = name.trimmingCharacters(in: .whitespaces)
        let trimmedHost = host.trimmingCharacters(in: .whitespaces)
        let trimmedUser = username.trimmingCharacters(in: .whitespaces)

        if trimmedName.isEmpty { issues.append(.emptyName) }
        if routes.isEmpty {
            if trimmedHost.isEmpty {
                issues.append(.emptyHost)
            } else if trimmedHost.rangeOfCharacter(from: .whitespacesAndNewlines) != nil || trimmedHost.contains("/") {
                issues.append(.invalidHost)
            }
            if !(1...65535).contains(port) { issues.append(.invalidPort) }
        } else {
            let enabled = routes.filter(\.enabled)
            if enabled.isEmpty { issues.append(.noEnabledRoutes) }
            if let preferredRouteID, !enabled.contains(where: { $0.id == preferredRouteID }) {
                issues.append(.invalidPreferredRoute)
            }
            if Set(routes.map(\.id)).count != routes.count { issues.append(.invalidRoute("路线标识重复")) }
            for (index, route) in routes.enumerated() {
                for issue in route.validationIssues() {
                    issues.append(.invalidRoute("第 \(index + 1) 条路线：\(issue.message)"))
                }
            }
        }
        if trimmedUser.isEmpty { issues.append(.emptyUsername) }
        if !resolution.isValid { issues.append(.invalidResolution) }
        if let scale = display.desktopScalePercent, !DisplayOptions.desktopScaleRange.contains(scale) {
            issues.append(.invalidDesktopScale)
        }

        var textualFields = [("显示名称", name), ("用户名", username), ("附加参数", extraArguments)]
        if routes.isEmpty { textualFields.append(("主机地址", host)) }
        for (field, value) in textualFields where value.containsLineBreak {
            issues.append(.containsNewline(field: field))
        }

        var effectiveTunnel = tunnel
        if !routes.isEmpty { effectiveTunnel.enabled = routes.contains { $0.enabled && $0.mode == .sshTunnel } }
        issues += effectiveTunnel.validationIssues()
        if diagnostics.collectRemoteLoad && !RemoteLoadSampler.isValidProcessName(diagnostics.remoteProcessName) {
            issues.append(.invalidRemoteProcessName)
        }
        issues += wake.validationIssues()
        issues += remote.validationIssues()

        // Folders are checked even while sharing is off, so the list stays usable.
        var seenNames = Set<String>()
        for folder in devices.folders {
            if !folder.hasValidName {
                issues.append(.invalidFolderName(folder.name))
            } else if !seenNames.insert(folder.name.lowercased()).inserted {
                issues.append(.duplicateFolderName(folder.name))
            }
            if !folder.hasValidPath { issues.append(.invalidFolderPath(folder.path)) }
        }
        // The transfer folder takes the share name "Soleil".
        if devices.transferFolder,
           devices.activeFolders.contains(where: { $0.name.lowercased() == TransferFolder.shareName.lowercased() }) {
            issues.append(.duplicateFolderName(TransferFolder.shareName))
        }

        if !extraArguments.containsLineBreak {
            do {
                _ = try FreeRDPArgBuilder.extraArgumentList(extraArguments)
            } catch let error as ArgumentError {
                issues.append(.extraArguments(error.message))
            } catch {
                issues.append(.extraArguments(error.localizedDescription))
            }
        }
        return issues
    }

    public var isValid: Bool { validationIssues().isEmpty }
}

extension Route {
    public func validationIssues() -> [ValidationIssue] {
        var issues: [ValidationIssue] = []
        if name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || name.utf8.count > 128
            || name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) {
            issues.append(.invalidRoute("请填写有效的路线名称（最多 128 个字节）"))
        }
        let address = host.trimmingCharacters(in: .whitespaces)
        if address.isEmpty { issues.append(.emptyHost) }
        else if address.rangeOfCharacter(from: .whitespacesAndNewlines) != nil || address.contains("/") {
            issues.append(.invalidHost)
        }
        if !(1...65535).contains(port) { issues.append(.invalidPort) }
        return issues
    }
}

extension WakeOptions {
    /// A MAC is optional until the profile enables automatic wake or requests a send.
    public func validationIssues(requireMAC: Bool = false) -> [ValidationIssue] {
        var issues: [ValidationIssue] = []
        if mac.trimmingCharacters(in: .whitespaces).isEmpty {
            if requireMAC || wakeBeforeConnect { issues.append(.emptyWakeMAC) }
        } else if macAddress == nil {
            issues.append(.invalidWakeMAC)
        }
        if IPv4Address(parsing: broadcast) == nil { issues.append(.invalidWakeBroadcast) }
        if !(1...65535).contains(port) { issues.append(.invalidWakePort) }
        if !Self.waitRange.contains(waitSeconds) { issues.append(.invalidWakeWait) }
        return issues
    }
}

extension String {
    var containsLineBreak: Bool {
        unicodeScalars.contains { $0 == "\n" || $0 == "\r" }
    }
}
