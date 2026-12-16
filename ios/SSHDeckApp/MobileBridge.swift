import SSHDeckCore
import UIKit

@MainActor
extension DeckModel {
    func mobileCapabilities() -> RPCValue {
        .object(["platform": .string("ios"), "bgTunnels": .bool(false), "remoteCore": .bool(true),
                 "devices": .bool(true), "disks": .bool(true), "liveTraffic": .bool(true),
                 "sshConfig": .bool(true), "liteMode": .bool(true), "gatewayPorts": .bool(false),
                 "qrPair": .bool(true), "notebook": .bool(true), "biometrics": .bool(true), "haptic": .bool(true)])
    }

    func mobileFeedback(_ request: WebRequest) -> RPCValue? {
        switch request.method {
        case "app.haptic":
            guard !locked else { return .bool(false) }
            switch request.params?["style"].string {
            case "light": UIImpactFeedbackGenerator(style: .light).impactOccurred()
            case "medium": UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
            case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
            default: return .bool(false)
            }
            return .bool(true)
        case "app.privacy":
            guard !locked else { return .bool(false) }
            if let enabled = request.params?["enabled"].bool { preferences.set(enabled, forKey: "mobilePrivacy") }
            return .bool(preferences.bool(forKey: "mobilePrivacy"))
        default:
            return nil
        }
    }
}
