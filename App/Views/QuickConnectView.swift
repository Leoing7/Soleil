import SoleilCore
import SwiftUI

/// ⌘K. Type a device or program name, or `用户@主机:端口`; ↑↓ choose, ↩ connects (a
/// program switches to its open window or opens), esc closes.
struct QuickConnectView: View {
    let model: QuickConnectModel
    let reachability: (UUID) -> DeviceReachability?

    @State private var query = ""
    @State private var highlighted = 0
    @FocusState private var isFocused: Bool
    @Environment(\.dismiss) private var dismiss

    private enum Choice: Identifiable {
        case saved(ConnectionProfile)
        case address(QuickConnect.Address)
        case program(QuickConnect.ProgramMatch)

        var id: String {
            switch self {
            case .saved(let profile): return profile.id.uuidString
            case .program(let program): return "program-\(program.id)"
            case .address(let address): return "address-\(address.username ?? "")@\(address.endpoint)"
            }
        }
    }

    private var choices: [Choice] {
        var result = QuickConnect.matches(query, in: model.profiles).prefix(8).map(Choice.saved)
        if let address = QuickConnect.address(query), QuickConnect.saved(address, in: model.profiles) == nil {
            result.insert(.address(address), at: result.isEmpty ? 0 : min(1, result.count))
        }
        result += model.programs(query, reachability: reachability).prefix(8).map(Choice.program)
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "bolt.horizontal")
                    .foregroundStyle(SoleilTheme.secondaryText)
                TextField("设备、远程程序、地址，或 用户@主机:端口", text: $query)
                    .textFieldStyle(.plain)
                    .font(.title3)
                    .focused($isFocused)
                    .onSubmit(activate)
                    .onKeyPress(.downArrow) {
                        highlighted = min(highlighted + 1, max(choices.count - 1, 0))
                        return .handled
                    }
                    .onKeyPress(.upArrow) {
                        highlighted = max(highlighted - 1, 0)
                        return .handled
                    }
            }
            .padding(14)
            Divider()
            if choices.isEmpty {
                Text(query.isEmpty ? "没有保存的设备" : "没有匹配的设备")
                    .font(.callout)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .padding(14)
            } else {
                VStack(spacing: 2) {
                    ForEach(Array(choices.enumerated()), id: \.element.id) { index, choice in
                        row(choice, isHighlighted: index == highlighted)
                            .contentShape(Rectangle())
                            .onTapGesture {
                                highlighted = index
                                activate()
                            }
                    }
                }
                .padding(6)
            }
        }
        .frame(width: 520)
        .onAppear { isFocused = true }
        .onChange(of: query) { _, _ in highlighted = 0 }
        .onExitCommand { dismiss() }
    }

    @ViewBuilder
    private func row(_ choice: Choice, isHighlighted: Bool) -> some View {
        HStack(spacing: 10) {
            switch choice {
            case .saved(let profile):
                if let status = reachability(profile.id) {
                    DeviceReachabilityDot(reachability: status)
                } else {
                    Image(systemName: "desktopcomputer").foregroundStyle(SoleilTheme.secondaryText)
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(profile.name).lineLimit(1)
                    Text(profile.routeDescription)
                        .font(.caption)
                        .foregroundStyle(isHighlighted ? SoleilTheme.onAccent.opacity(0.8) : SoleilTheme.secondaryText)
                        .lineLimit(1)
                }
            case .program(let program):
                programIcon(program)
                VStack(alignment: .leading, spacing: 1) {
                    Text(program.title).lineLimit(1)
                }
                .opacity(program.isOffline && !isHighlighted ? 0.6 : 1)
                if program.isRunning {
                    Image(systemName: "macwindow")
                        .foregroundStyle(isHighlighted ? SoleilTheme.onAccent.opacity(0.8) : SoleilTheme.secondaryText)
                }
            case .address(let address):
                Image(systemName: "plus.circle")
                VStack(alignment: .leading, spacing: 1) {
                    Text("用默认设置连接 \(address.username ?? model.defaultUsername)@\(address.endpoint)")
                        .lineLimit(1)
                }
            }
            Spacer()
            if isHighlighted { Text("↩").foregroundStyle(SoleilTheme.onAccent.opacity(0.8)) }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .foregroundStyle(isHighlighted ? SoleilTheme.onAccent : .primary)
        .background(isHighlighted ? SoleilTheme.accent : .clear, in: RoundedRectangle(cornerRadius: 6))
    }

    private func activate() {
        let all = choices
        guard all.indices.contains(highlighted) else { return }
        switch all[highlighted] {
        case .saved(let profile): model.connect(profile.id)
        case .address(let address): model.connect(address)
        case .program(let program): model.open(program)
        }
    }

    @ViewBuilder
    private func programIcon(_ program: QuickConnect.ProgramMatch) -> some View {
        if let data = program.app.icon, let image = NSImage(data: data) {
            Image(nsImage: image).resizable().interpolation(.high).frame(width: 18, height: 18)
        } else {
            Image(systemName: "app").foregroundStyle(SoleilTheme.secondaryText)
        }
    }
}

/// Above the device list while quick-connected devices are not saved.
struct UnsavedDeviceBanner: View {
    let model: QuickConnectModel

    var body: some View {
        ForEach(model.unsaved) { profile in
            HStack(spacing: 10) {
                Label("“\(profile.name)”是临时连接，退出后不保留", systemImage: "bolt.horizontal")
                    .font(.callout)
                Spacer()
                Button("不保存") { model.discard(profile.id) }
                Button("保存并编辑…") { model.saveAndEdit(profile.id) }
                Button("保存") { model.save(profile.id) }
            }
            .controlSize(.small)
            .padding(.horizontal, SoleilTheme.gridPadding)
            .padding(.vertical, 8)
            .background(SoleilTheme.accent.opacity(0.12))
        }
    }
}
