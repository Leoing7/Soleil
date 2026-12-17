import SoleilCore
import SwiftUI

/// AD2 / AD3 in the host window: whether Windows opens any program as a RemoteApp, and the
/// Start menu programs to add to the device's list.
struct RemoteAppHostSection: View {
    @Bindable var model: RemoteHostModel
    @State private var confirming: Confirmation?
    @State private var showsStartApps = false

    enum Confirmation: String, Identifiable {
        case allow, restrict, restore
        var id: String { rawValue }

        var title: String {
            switch self {
            case .allow: "允许打开任意程序"
            case .restrict: "仅允许打开已发布的程序"
            case .restore: "恢复修改前的设置"
            }
        }

        var button: String {
            switch self {
            case .allow: "允许"
            case .restrict: "限制"
            case .restore: "恢复"
            }
        }
    }

    var body: some View {
        Section("远程程序") {
            if let reading = model.allowList {
                Toggle("允许打开任意程序", isOn: Binding(
                    get: { reading.allowsAnyProgram },
                    set: { confirming = $0 ? .allow : .restrict }
                ))
                .toggleStyle(.switch)
                .disabled(model.isBusy || !reading.isAdministrator || !reading.canChange)
                .help(!reading.isAdministrator ? "需要管理员账户" :
                        reading.canChange ? "关闭后，仅允许打开已发布的程序" : "无法修改当前设置")
                if model.allowListBackup != nil {
                    Button("恢复修改前的设置…") { confirming = .restore }
                        .disabled(model.isBusy || !reading.isAdministrator)
                }
            } else {
                LabeledContent("允许打开任意程序") {
                    Button("读取") { model.perform(.readAllowList) }
                        .disabled(model.isBusy)
                }
            }
            LabeledContent("远程程序列表") {
                Button("从开始菜单添加…") {
                    showsStartApps = true
                    if model.startApps == nil { model.perform(.listStartApps) }
                }
                .disabled(model.isBusy)
            }
        }
        .sheet(item: $confirming) { kind in
            RemoteAppAllowListConfirmation(kind: kind, original: model.allowListBackup?.original) {
                confirming = nil
                switch kind {
                case .allow: model.perform(.setRemoteAppAllowList(true))
                case .restrict: model.perform(.setRemoteAppAllowList(false))
                case .restore: model.perform(.restoreAllowList)
                }
            } onCancel: { confirming = nil }
        }
        .sheet(isPresented: $showsStartApps) {
            StartAppsPicker(model: model) { showsStartApps = false }
        }
    }
}

struct RemoteAppAllowListConfirmation: View {
    let kind: RemoteAppHostSection.Confirmation
    let original: Int?
    let onConfirm: () -> Void
    let onCancel: () -> Void

    private var detail: String {
        switch kind {
        case .allow: "登录这台电脑的用户将可以打开任意远程程序。下次连接后生效。"
        case .restrict: "登录这台电脑的用户只能打开已发布的远程程序。下次连接后生效。"
        case .restore:
            original == 1 ? "恢复为允许打开任意程序。下次连接后生效。"
                : "恢复为仅允许打开已发布的程序。下次连接后生效。"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(kind.title)
                .font(.title3.bold())
            Text(detail)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button("取消", role: .cancel, action: onCancel)
                    .keyboardShortcut(.cancelAction)
                Button(kind.button, action: onConfirm)
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 480)
    }
}

/// The Windows Start menu, read over SSH, with "添加" per program.
struct StartAppsPicker: View {
    @Bindable var model: RemoteHostModel
    let onDone: () -> Void
    @State private var filter = ""

    private var apps: [StartApp] {
        let all = model.startApps?.apps ?? []
        let text = filter.trimmingCharacters(in: .whitespaces)
        return text.isEmpty ? all : all.filter { $0.name.localizedCaseInsensitiveContains(text) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("从开始菜单添加远程程序")
                .font(.title3.bold())
            TextField("搜索", text: $filter)
            if let listing = model.startApps {
                List(apps) { app in
                    StartAppRow(app: app, added: model.hasRemoteApp(app),
                                problem: RemoteAppCatalog.problem(for: app, windowsFolder: listing.windowsFolder)) {
                        _ = model.addRemoteApp(app)
                    }
                }
                .frame(minHeight: 320)
            } else if model.isBusy {
                ProgressView("正在读取开始菜单…")
                    .frame(maxWidth: .infinity, minHeight: 320)
            } else {
                VStack(spacing: 8) {
                    Text(model.notice?.title ?? "还没有读取开始菜单。")
                        .foregroundStyle(SoleilTheme.secondaryText)
                    Button("读取") { model.perform(.listStartApps) }
                }
                .frame(maxWidth: .infinity, minHeight: 320)
            }
            HStack {
                Spacer()
                Button("完成", action: onDone)
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 560)
    }
}
