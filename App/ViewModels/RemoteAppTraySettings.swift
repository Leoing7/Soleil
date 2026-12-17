import Foundation

enum RemoteAppTraySettings {
    static let key = "showsRemoteAppTrayIcons"
    static let defaultEnabled = true

    static var enabled: Bool {
        UserDefaults.standard.object(forKey: key) as? Bool ?? defaultEnabled
    }
}
