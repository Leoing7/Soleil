import SoleilCore
import SwiftUI

struct ServerTuningSection: View {
    @Bindable var model: RemoteHostModel
    let target: ServerTuning.Target

    @State private var selections: [String: ServerTuning.Selection] = [:]
    @State private var confirmation: Confirmation?

    private struct Confirmation: Identifiable {
        var changes: [ServerTuning.Change]
        var operation: RemoteHostModel.Operation

        var isRestore: Bool { operation == .restoreTuning }
        var id: Bool { isRestore }
    }

    var body: some View {
        Section("服务端画质") {
            if let reading = model.tuning, reading.target == target {
                ForEach(ServerTuning.items(for: target)) { item in
                    row(item, reading: reading)
                }
                if target == .proRDP {
                    LabeledContent("码率") {
                        Text(reading.info["bitrateMbps"].flatMap(Int.init).map { "\($0) Mbit/s" } ?? "默认（60 Mbit/s）")
                    }
                    .help("在 ProRDP 中设置码率")
                }
                HStack {
                    if let backup = model.tuningBackup {
                        Button("恢复修改前的设置…") {
                            confirmation = Confirmation(changes: ServerTuning.restoreChanges(backup, reading: reading),
                                                        operation: .restoreTuning)
                        }
                        .disabled(model.isBusy || !reading.isAdministrator || !backup.applies(to: reading))
                    }
                    Spacer()
                    let changes = ServerTuning.changes(for: reading, selections: selections)
                    Button("应用更改…") {
                        confirmation = Confirmation(changes: changes, operation: .applyTuning(changes))
                    }
                    .disabled(model.isBusy || !reading.isAdministrator || changes.isEmpty)
                }
            } else {
                LabeledContent("画质设置") {
                    Button("读取") { model.perform(.readTuning) }
                        .disabled(model.isBusy)
                }
            }
        }
        .onChange(of: model.tuning) { selections.removeAll() }
        .sheet(item: $confirmation) { request in
            confirmationSheet(request)
        }
    }

    private func row(_ item: ServerTuning.Item, reading: ServerTuning.Reading) -> some View {
        let current = reading.selection(for: item)
        return Picker(item.title, selection: Binding(
            get: { selections[item.id] ?? current },
            set: { selections[item.id] = $0 == current ? nil : $0 }
        )) {
            if !item.choices.contains(where: { $0.id == current }) {
                Text(item.label(for: current)).tag(current)
            }
            ForEach(item.choices) { choice in
                Text(choice.title).tag(choice.id)
            }
        }
        .pickerStyle(.menu)
        .disabled(model.isBusy || !reading.isAdministrator || !reading.canChange(item))
        .help(reading.isAdministrator ? item.purpose : "需要管理员账户")
    }

    private func confirmationSheet(_ request: Confirmation) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(request.isRestore ? "恢复修改前的设置" : "应用服务端画质更改")
                .font(.title3.bold())
            ForEach(request.changes) { change in
                VStack(alignment: .leading, spacing: 3) {
                    Text(change.item.title).font(.headline)
                    Text("\(change.item.label(for: change.previous)) → \(change.item.label(for: change.selection))")
                    Text(change.item.effect)
                        .foregroundStyle(SoleilTheme.secondaryText)
                }
            }
            HStack {
                Spacer()
                Button("取消", role: .cancel) { confirmation = nil }
                    .keyboardShortcut(.cancelAction)
                Button(request.isRestore ? "恢复" : "应用") {
                    confirmation = nil
                    model.perform(request.operation)
                }
                .keyboardShortcut(.defaultAction)
                .disabled(request.changes.isEmpty)
            }
        }
        .padding(20)
        .frame(width: 520)
    }
}
