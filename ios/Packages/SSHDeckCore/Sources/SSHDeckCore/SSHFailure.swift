import Foundation

public enum SSHFailure: LocalizedError, Equatable, Sendable {
    case hostInvalid, noCredential, authenticationFailed, untrustedHost, connectionFailed
    case invalidKey, unsupportedKey, passphraseRequired, keyDecryption
    case channelRefused, closed, outputTooLarge, timedOut, invalidData, unsupported, routeInvalid
    case commandFailed(Int)

    public var errorDescription: String? {
        switch self {
        case .hostInvalid: "请检查主机地址、端口和用户名"
        case .noCredential: "请为主机保存 SSH 凭据"
        case .authenticationFailed: "SSH 认证失败，请检查凭据"
        case .untrustedHost: "主机指纹尚未信任"
        case .connectionFailed: "SSH 连接失败，请检查地址、端口和主机算法"
        case .invalidKey: "私钥格式无效"
        case .unsupportedKey: "此私钥格式或加密算法暂不支持"
        case .passphraseRequired: "请填写私钥口令"
        case .keyDecryption: "私钥口令错误或私钥已损坏"
        case .channelRefused: "远端拒绝打开 SSH 会话"
        case .closed: "SSH 会话已关闭"
        case .outputTooLarge: "远端返回的数据超过限制"
        case .timedOut: "SSH 操作超时"
        case .invalidData: "远端返回的数据无效"
        case .unsupported: "此操作当前不可用"
        case .routeInvalid: "跳板机路线无效"
        case .commandFailed(let code): "远端命令退出状态为 \(code)"
        }
    }
}
