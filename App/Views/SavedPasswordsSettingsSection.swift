import SoleilCore
import SwiftUI

/// 设置 › 安全 › 已保存的密码. Lists the keychain items from their attributes only, so it never
/// asks for keychain access; deletes one at a time or every orphan (no device left for it).
struct SavedPasswordsSettingsSection: View {
    /// Saved and temporary devices, to name each entry and find the orphans.
    let profiles: () -> [ConnectionProfile]
    /// Hosts in ~/.ssh/config and notebook entries, for the SSH tool's passwords.
    /// nil when ~/.ssh/config cannot be read: its passwords are then never called orphans.
    var sshHosts: () -> Set<String>? = { nil }
    var notes: () -> [UUID: String] = { [:] }

    @State private var entries: [SavedPasswordEntry] = []
    @State private var known: [UUID: String] = [:]
    @State private var knownHosts: Set<String>?
    @State private var knownNotes: [UUID: String] = [:]
    @State private var message: String?
    @State private var pendingDelete: [SavedPasswordEntry] = []
    @State private var deleting = false
    @State private var migrating = false
    @State private var legacyAccounts: Set<String> = []
    @State private var migratedLegacy: [String] = []
    @State private var confirmCleanup = false
    /// Drops the answer of a read that a newer one replaced.
    @State private var loadGeneration = 0
    @State private var page = 0

    private var orphans: [SavedPasswordEntry] { entries.filter(isOrphan) }

    private func isOrphan(_ entry: SavedPasswordEntry) -> Bool {
        if entry.sshHostAlias != nil, knownHosts == nil { return false }
        return SavedPasswordList.isOrphan(entry, known: Set(known.keys), sshHosts: knownHosts ?? [],
                                          notes: Set(knownNotes.keys))
    }

    var body: some View {
        Section {
            if entries.isEmpty {
                Text("没有保存的密码")
                    .foregroundStyle(SoleilTheme.secondaryText)
            }
            let paging = Paging(total: entries.count, size: Paging.listSize, requested: page)
            ForEach(Array(entries.page(paging))) { entry in
                row(entry)
            }
            PageBar(page: $page, paging: paging)
            if !orphans.isEmpty {
                HStack {
                    Spacer()
                    Button("清理 \(orphans.count) 个孤立条目") { pendingDelete = orphans }
                        .help("孤立密码指向已删除的设备、SSH 主机或笔记")
                }
            }
            if !migratedLegacy.isEmpty {
                HStack {
                    Spacer()
                    Button("清理 \(migratedLegacy.count) 个已迁移的旧条目") { confirmCleanup = true }
                        .disabled(migrating || deleting)
                        .help("删除已迁移的旧密码")
                }
            }
            if let message {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.danger)
            }
        } header: {
            Text("已保存的密码")
        }
        .task { reload() }
        .confirmationDialog(dialogTitle, isPresented: Binding(get: { !pendingDelete.isEmpty },
                                                               set: { if !$0 { pendingDelete = [] } })) {
            Button("删除", role: .destructive) { delete(pendingDelete) }
            Button("取消", role: .cancel) { pendingDelete = [] }
        } message: {
            Text("删除后需要重新输入密码。")
        }
        .confirmationDialog("清理 \(migratedLegacy.count) 个已迁移的旧条目？", isPresented: $confirmCleanup) {
            Button("清理", role: .destructive) { cleanupMigrated() }
            Button("取消", role: .cancel) {}
        } message: {
            Text("删除已迁移的旧条目。macOS 可能逐个要求确认。")
        }
    }

    private var dialogTitle: String {
        pendingDelete.count == 1 ? "删除“\(name(pendingDelete[0]))”的\(kindTitle(pendingDelete[0]))密码？"
            : "删除 \(pendingDelete.count) 个孤立的密码？"
    }

    private func row(_ entry: SavedPasswordEntry) -> some View {
        let isOrphan = isOrphan(entry)
        return HStack(spacing: 10) {
            Image(systemName: entry.noteID != nil ? "book.closed" : entry.kind == .ssh ? "terminal" : "key")
                .foregroundStyle(SoleilTheme.iconForeground)
                .frame(width: 18)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(name(entry)).lineLimit(1)
                    if isOrphan {
                        Text("孤立")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(SoleilTheme.warning)
                            .padding(.horizontal, 5)
                            .overlay(Capsule().strokeBorder(SoleilTheme.warning.opacity(0.7)))
                    }
                }
                Text("\(kindTitle(entry)) · \(entry.summary)")
                    .font(.caption)
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(entry.summary)
            }
            Spacer()
            if !isOrphan, legacyAccounts.contains(entry.account) {
                Button("迁移") { migrate(entry) }
                    .disabled(migrating || deleting)
                    .help("将旧密码加入已保存的密码")
            }
            Button {
                pendingDelete = [entry]
            } label: {
                Image(systemName: "trash")
            }
            .buttonStyle(.borderless)
            .disabled(migrating || deleting)
            .help("删除这个保存的密码")
            .accessibilityLabel("删除\(name(entry))的\(kindTitle(entry))密码")
        }
        .accessibilityElement(children: .contain)
    }

    private func kindTitle(_ entry: SavedPasswordEntry) -> String {
        if entry.sshHostAlias != nil { return "SSH 主机" }
        if entry.noteID != nil { return "笔记本" }
        return entry.kind == .ssh ? "SSH" : "远程桌面"
    }

    /// The device's name now, else the name saved in the item's label.
    private func name(_ entry: SavedPasswordEntry) -> String {
        if let id = entry.profileID, let name = known[id] { return name }
        if let alias = entry.sshHostAlias { return alias }
        if let note = entry.noteID, let title = knownNotes[note] { return title }
        for prefix in ["Soleil 笔记本：", "Soleil SSH 主机：", "Soleil SSH：", "Soleil："] where entry.label.hasPrefix(prefix) {
            return String(entry.label.dropFirst(prefix.count))
        }
        return entry.label.isEmpty ? entry.account : entry.label
    }

    private func reload() {
        known = Dictionary(profiles().map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
        knownHosts = sshHosts()
        knownNotes = notes()
        loadGeneration &+= 1
        let generation = loadGeneration
        Task {
            let result: Result<StartupSavedPasswords.Listing, any Error>
            do { result = .success(try await StartupSavedPasswords.shared.listing()) } catch { result = .failure(error) }
            guard generation == loadGeneration else { return }
            switch result {
            case .success(let listing):
                legacyAccounts = listing.legacyAccounts
                migratedLegacy = listing.migratedLegacyAccounts
                // By device, the remote desktop's password before the SSH one.
                entries = listing.entries.sorted { a, b in
                    let (x, y) = (name(a), name(b))
                    if x != y { return x.localizedStandardCompare(y) == .orderedAscending }
                    return a.kind == .rdp && b.kind == .ssh
                }
                message = nil
            case .failure(let error):
                entries = []
                legacyAccounts = []
                migratedLegacy = []
                message = "无法读取钥匙串：\(error.localizedDescription)"
            }
        }
    }

    private func cleanupMigrated() {
        guard !deleting, !migrating else { return }
        let targets = migratedLegacy
        deleting = true
        Task {
            let failed = await StartupSavedPasswords.shared.removeMigratedLegacy(targets)
            deleting = false
            reload()
            if failed > 0 { message = "有 \(failed) 个旧条目没有删除（钥匙串拒绝或已取消）。" }
        }
    }

    private func migrate(_ entry: SavedPasswordEntry) {
        guard !migrating, !deleting, let id = entry.profileID else { return }
        let currentProfiles = profiles()
        migrating = true
        Task {
            defer { migrating = false }
            guard await SavedPasswordUnlock.allowsRead(id, device: name(entry), unattended: false) else { return }
            do {
                if try await StartupSavedPasswords.shared.migrate(account: entry.account, profiles: currentProfiles) {
                    reload()
                } else {
                    message = "迁移未完成。当前设备设置和旧凭据需要匹配，并且要允许钥匙串读取。"
                }
            } catch {
                message = "迁移未完成：\(error.localizedDescription)"
            }
        }
    }

    private func delete(_ targets: [SavedPasswordEntry]) {
        guard !deleting, !migrating else { return }
        deleting = true
        pendingDelete = []
        let store = StartupSavedPasswords.shared.passwords.store
        Task {
            let failed = await Task.detached {
                var failures = 0
                for entry in targets {
                    do { try store.delete(account: entry.account) } catch { failures += 1 }
                }
                return failures
            }.value
            deleting = false
            reload()
            if failed > 0 { message = "有 \(failed) 个条目没有删除（钥匙串拒绝或已取消）。" }
        }
    }
}
