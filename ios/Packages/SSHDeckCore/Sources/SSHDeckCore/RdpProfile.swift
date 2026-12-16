import Foundation

public enum RdpProfile {
    public static func render(_ device: DesktopDevice, localPort: Int? = nil, appID: String? = nil) throws -> String {
        try device.validate()
        guard (localPort != nil) == (device.route.kind == "ssh"),
              (1...65535).contains(localPort ?? device.port) else { throw DeviceError.invalid }
        let host = localPort == nil ? device.host : "127.0.0.1"
        let address = host.contains(":") ? "[\(host)]" : host
        let display = device.display, redirect = device.redirect, experience = device.experience
        let network = experience?.network ?? "auto"
        let mode = ["lan": 6, "broadband": 4, "mobile": 2][network] ?? 7
        let audio = ["remote": 1, "off": 2][redirect?.audio ?? "local"] ?? 0
        var lines = ["full address:s:\(address):\(localPort ?? device.port)",
                     "authentication level:i:2", "enablecredsspsupport:i:1",
                     "connection type:i:\(mode)", "audiomode:i:\(audio)"]
        if !device.username.isEmpty { lines.append("username:s:" + device.username) }
        func flag(_ key: String, _ enabled: Bool) { lines.append("\(key):i:\(enabled ? 1 : 0)") }
        flag("autoreconnection enabled", experience?.reconnect ?? true)
        flag("networkautodetect", mode == 7)
        flag("bandwidthautodetect", mode == 7)
        flag("disable wallpaper", experience?.wallpaper == false)
        flag("allow font smoothing", experience?.fontSmoothing ?? true)
        flag("bitmapcachepersistenable", experience?.bitmapCache ?? true)
        flag("redirectclipboard", redirect?.clipboard ?? true)
        flag("audiocapturemode", redirect?.microphone ?? false)
        flag("redirectprinters", redirect?.printers ?? false)
        flag("redirectsmartcards", redirect?.smartcards ?? false)
        flag("use multimon", display?.multimon ?? false)
        if redirect?.drives == true { lines.append("drivestoredirect:s:*") }
        if let scale = display?.scale, [100,125,150,175,200,250,300].contains(scale) {
            lines.append("desktopscalefactor:i:\(scale)")
        }
        if let appID {
            guard let app = device.apps.first(where: { $0.id == appID }) else { throw ConfigError.missingItem }
            lines += ["remoteapplicationmode:i:1", "remoteapplicationprogram:s:" + app.program,
                      "remoteapplicationcmdline:s:" + app.args, "remoteapplicationname:s:" + app.name,
                      "disableremoteappcapscheck:i:1", "alternate shell:s:rdpinit.exe"]
            if !app.workingDir.isEmpty { lines.append("shell working directory:s:" + app.workingDir) }
        } else {
            lines.append("screen mode id:i:\(display?.mode == "fullscreen" ? 2 : 1)")
            flag("smart sizing", display?.smartSizing ?? true)
            flag("dynamic resolution", display?.dynamicResolution ?? true)
            if let w = display?.width, let h = display?.height, (1...8192).contains(w), (1...8192).contains(h) {
                lines += ["desktopwidth:i:\(w)", "desktopheight:i:\(h)"]
            }
        }
        return "\u{feff}" + lines.joined(separator: "\r\n") + "\r\n"
    }
}
