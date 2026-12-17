import SwiftUI

/// A device icon preset. Stored in `ConnectionProfile.iconID`.
struct DeviceIcon: Identifiable, Hashable {
    let id: String
    let title: String
    let symbol: String
}

/// Device icon presets. Add or reorder entries to change what the editor offers.
enum DeviceIconCatalog {
    static let all: [DeviceIcon] = [
        DeviceIcon(id: "desktop", title: "台式机", symbol: "desktopcomputer"),
        DeviceIcon(id: "macmini", title: "Mac mini", symbol: "macmini"),
        DeviceIcon(id: "macstudio", title: "Mac Studio", symbol: "macstudio"),
        DeviceIcon(id: "laptop", title: "笔记本", symbol: "laptopcomputer"),
        DeviceIcon(id: "pc", title: "PC", symbol: "pc"),
        DeviceIcon(id: "display", title: "显示器", symbol: "display"),
        DeviceIcon(id: "server", title: "服务器", symbol: "server.rack"),
        DeviceIcon(id: "cloud", title: "云主机", symbol: "cloud"),
    ]

    static let fallback = all[0]

    static func icon(for id: String) -> DeviceIcon {
        all.first { $0.id == id } ?? fallback
    }
}
