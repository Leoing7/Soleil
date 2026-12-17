import Foundation

/// The bundled engine accepts these overrides only for a RemoteApp launch.
public enum RemoteAppTrayLaunch {
    public static let modeVariable = "SOLEIL_RAIL_TRAY"
    public static let deviceNameVariable = "SOLEIL_RAIL_DEVICE_NAME"
    public static let deviceSymbolVariable = "SOLEIL_RAIL_DEVICE_SYMBOL"
    public static let deviceIDVariable = "SOLEIL_RAIL_DEVICE_ID"

    public static func environment(for arguments: [String], bundled: Bool, enabled: Bool,
                                   deviceName: String, deviceSymbol: String = "", deviceID: UUID? = nil) -> [String: String] {
        guard bundled, arguments.contains(where: { $0.hasPrefix("/app:program:") }) else { return [:] }
        guard enabled else { return [modeVariable: "off"] }
        let label = String(String.UnicodeScalarView(deviceName.unicodeScalars
            .filter { !CharacterSet.controlCharacters.contains($0) && !CharacterSet.newlines.contains($0) }
            .prefix(128))).trimmingCharacters(in: .whitespaces)
        var environment = [modeVariable: "on"]
        if !label.isEmpty { environment[deviceNameVariable] = label }
        if !deviceSymbol.isEmpty, deviceSymbol.utf8.count <= 64,
           deviceSymbol.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 46 }) {
            environment[deviceSymbolVariable] = deviceSymbol
        }
        if let deviceID { environment[deviceIDVariable] = deviceID.uuidString }
        return environment
    }
}
