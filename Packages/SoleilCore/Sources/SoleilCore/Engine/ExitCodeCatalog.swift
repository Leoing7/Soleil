import Foundation

/// What the error sheet offers as the main way out.
public enum RecoveryAction: Equatable, Sendable {
    /// Retry with the same password.
    case retry
    /// Ask for the password again, then retry.
    case reenterPassword
    /// Ask for the SSH tunnel's password again, then retry.
    case reenterSSHPassword
    /// The connection details are probably wrong.
    case editConnection
    /// Retry once with `CertificatePolicy.prompt` so the user can confirm the new certificate.
    case certificatePrompt
}

/// A failure shown in `ConnectionErrorSheet`.
public struct SessionError: Equatable, Sendable {
    public var code: Int
    public var tag: String?
    public var title: String
    public var detail: String
    public var action: RecoveryAction
    /// Raw message reported by the engine, if any.
    public var engineMessage: String?

    public init(code: Int, tag: String?, title: String, detail: String, action: RecoveryAction,
                engineMessage: String? = nil) {
        self.code = code
        self.tag = tag
        self.title = title
        self.detail = detail
        self.action = action
        self.engineMessage = engineMessage
    }
}

/// Maps FreeRDP 3.33.1 SDL client exit codes (client/SDL/SDL3/sdl_utils.hpp) to UI text.
public enum ExitCodeCatalog {
    /// Codes that end a session normally: return to the list silently.
    public static let silentCodes: Set<Int> = [0, 1, 2, 11, 145]

    /// Exit code names from `sdl::error::EXIT_CODE`.
    public static let tags: [Int: String] = [
        0: "SUCCESS", 1: "DISCONNECT", 2: "LOGOFF", 3: "IDLE_TIMEOUT", 4: "LOGON_TIMEOUT",
        5: "CONN_REPLACED", 6: "OUT_OF_MEMORY", 7: "CONN_DENIED", 8: "CONN_DENIED_FIPS",
        9: "USER_PRIVILEGES", 10: "FRESH_CREDENTIALS_REQUIRED", 11: "DISCONNECT_BY_USER",
        16: "LICENSE_INTERNAL", 17: "LICENSE_NO_LICENSE_SERVER", 18: "LICENSE_NO_LICENSE",
        19: "LICENSE_BAD_CLIENT_MSG", 20: "LICENSE_HWID_DOESNT_MATCH", 21: "LICENSE_BAD_CLIENT",
        22: "LICENSE_CANT_FINISH_PROTOCOL", 23: "LICENSE_CLIENT_ENDED_PROTOCOL",
        24: "LICENSE_BAD_CLIENT_ENCRYPTION", 25: "LICENSE_CANT_UPGRADE",
        26: "LICENSE_NO_REMOTE_CONNECTIONS", 32: "RDP",
        128: "PARSE_ARGUMENTS", 129: "MEMORY", 130: "PROTOCOL", 131: "CONN_FAILED",
        132: "AUTH_FAILURE", 133: "NEGO_FAILURE", 134: "LOGON_FAILURE", 135: "ACCOUNT_LOCKED_OUT",
        136: "PRE_CONNECT_FAILED", 137: "CONNECT_UNDEFINED", 138: "POST_CONNECT_FAILED",
        139: "DNS_ERROR", 140: "DNS_NAME_NOT_FOUND", 141: "CONNECT_FAILED",
        142: "MCS_CONNECT_INITIAL_ERROR", 143: "TLS_CONNECT_FAILED", 144: "INSUFFICIENT_PRIVILEGES",
        145: "CONNECT_CANCELLED", 147: "CONNECT_TRANSPORT_FAILED", 148: "CONNECT_PASSWORD_EXPIRED",
        149: "CONNECT_PASSWORD_MUST_CHANGE", 150: "CONNECT_KDC_UNREACHABLE",
        151: "CONNECT_ACCOUNT_DISABLED", 152: "CONNECT_PASSWORD_CERTAINLY_EXPIRED",
        153: "CONNECT_CLIENT_REVOKED", 154: "CONNECT_WRONG_PASSWORD", 155: "CONNECT_ACCESS_DENIED",
        156: "CONNECT_ACCOUNT_RESTRICTION", 157: "CONNECT_ACCOUNT_EXPIRED",
        158: "CONNECT_LOGON_TYPE_NOT_GRANTED", 159: "CONNECT_NO_OR_MISSING_CREDENTIALS",
        160: "CONNECT_TARGET_BOOTING", 161: "CONNECT_HYBRID_REQUIRED_BY_SERVER", 255: "UNKNOWN",
    ]

    public static func tag(for code: Int) -> String? { tags[code] }

    /// Code 1 (DISCONNECT) is a normal end for a session that was up. Before it ever connected it is
    /// a failed start, which must not end silently. `neverStarted` covers an engine without events
    /// that exits while still launching. `stuckAt` names the step the attempt last reached.
    public static func startupFailure(for outcome: SessionOutcome, neverStarted: Bool,
                                      stuckAt step: String?) -> SessionError? {
        guard outcome.code == 1, !outcome.terminatedByUser, !outcome.terminatedBySignal, !outcome.didConnect,
              outcome.sawEvents || neverStarted else { return nil }
        let detail = step.map { "连接停在“\($0)”这一步，远程桌面没有建立。" } ?? "远程桌面没有建立。"
        return SessionError(code: 1, tag: outcome.tag ?? tag(for: 1), title: "没能连上远程桌面",
                            detail: detail, action: .retry, engineMessage: outcome.message)
    }

    /// nil for a normal end of session.
    public static func error(for outcome: SessionOutcome, endpoint: String,
                             certificatePolicy: CertificatePolicy? = nil) -> SessionError? {
        // Soleil asked the engine to stop (disconnect / quit): whatever code the
        // engine reports on the way out (usually 145 CONNECT_CANCELLED), it is not a failure.
        if outcome.terminatedByUser { return nil }
        if outcome.terminatedBySignal {
            return SessionError(
                code: outcome.code, tag: nil,
                title: "会话引擎意外退出",
                detail: "引擎进程因信号 \(outcome.code) 结束。",
                action: .retry)
        }
        let code = outcome.code
        if silentCodes.contains(code) { return nil }
        let tag = outcome.tag ?? tag(for: code)
        let message = outcome.message
        func make(_ title: String, _ detail: String, _ action: RecoveryAction) -> SessionError {
            SessionError(code: code, tag: tag, title: title, detail: detail, action: action, engineMessage: message)
        }

        switch code {
        case 3:
            return make("会话因空闲超时被断开", "远程桌面长时间没有操作，服务端结束了会话。", .retry)
        case 4:
            return make("登录超时", "在规定时间内没有完成登录。", .retry)
        case 5:
            return make("会话被另一个连接取代", "同一账户从别处登录，当前会话被服务端断开。", .retry)
        case 6, 129:
            return make("内存不足", "FreeRDP 无法分配所需内存。", .retry)
        case 7, 8, 9, 144, 155, 156, 158:
            return make("服务端拒绝了连接", "账户可能没有远程登录权限，请在服务端检查该用户的访问设置。", .editConnection)
        case 10:
            return make("需要重新输入凭据", "服务端要求提供新的凭据。", .reenterPassword)
        case 16...26:
            return make("远程桌面许可错误", "服务端的远程桌面许可校验失败（\(tag ?? "LICENSE")）。", .retry)
        case 32...127:
            return make("服务端结束了会话", "服务端返回了 RDP 协议错误（\(tag ?? "代码 \(code)")）。", .retry)
        case 128:
            return make("连接参数有误", "FreeRDP 无法解析参数，请检查附加参数。", .editConnection)
        case 130, 137, 142:
            return make("协议错误", "与服务端的协议交互失败。", .retry)
        case 131, 141, 147:
            return make("无法连接到 \(endpoint)", "网络不通、主机未开机，或端口未开放。请检查主机地址和端口。", .editConnection)
        case 132, 134, 154, 159:
            return make("用户名或密码错误", "服务端拒绝了这组凭据，请重新输入密码。", .reenterPassword)
        case 133:
            return make("安全协议协商失败", "客户端与服务端没有共同支持的安全协议（NLA / TLS）。", .editConnection)
        case 135:
            return make("账户已被锁定", "多次登录失败导致账户被锁定，请稍后再试或联系管理员。", .editConnection)
        case 136, 138:
            return make("会话初始化失败", "FreeRDP 在建立会话时出错，请查看日志。", .retry)
        case 139, 140:
            return make("找不到主机", "无法解析主机名，请检查主机地址。", .editConnection)
        case 143:
            if certificatePolicy == .ignore {
                return make("TLS 握手失败", "这台设备已设为忽略 RDP 证书。请检查目标服务和 TLS 协商错误。", .retry)
            }
            if case .untrusted = RDPCertificateStore.verificationIssue(inLog: outcome.logTail) {
                return make("没有可用的 RDP 证书信任记录",
                            "核对当前路线的主机和端口。要核对并信任服务端提供的证书，可以用「每次询问」重试。",
                            .certificatePrompt)
            }
            if case .changed = RDPCertificateStore.verificationIssue(inLog: outcome.logTail) {
                return make("RDP 证书验证失败", "引擎报告当前路线的证书与信任记录不符。请核对下方指纹。",
                            .certificatePrompt)
            }
            return make("TLS 连接失败",
                        "TLS 或证书验证失败。可查看会话日志；如果需要核对服务端证书，可以用「每次询问」重试。",
                        .certificatePrompt)
        case 148, 149, 152:
            return make("密码已过期", "需要先在服务端修改密码。", .editConnection)
        case 150:
            return make("无法连接 Kerberos 服务器", "KDC 不可达。", .retry)
        case 151, 157:
            return make("账户已停用或过期", "请联系管理员。", .editConnection)
        case 153:
            return make("客户端证书已被吊销", "请联系管理员。", .editConnection)
        case 160:
            return make("目标主机正在启动", "远程主机还在启动，请稍后重试。", .retry)
        case 161:
            return make("服务端要求混合认证", "服务端要求 NLA（CredSSP）认证。", .editConnection)
        default:
            return make("连接异常结束", "引擎以代码 \(code)\(tag.map { "（\($0)）" } ?? "") 退出，请查看日志。", .retry)
        }
    }
}
