import SoleilCore
import AppKit
import SwiftUI

/// 设置 › 安全: how to connect an AI client to Soleil over MCP (first version: read-only).
struct AIShareSettingsSection: View {
    @State private var copied: String?

    private var bridge: String { AIShareController.bridgePath }

    private var claudeCommand: String { "claude mcp add soleil -- \"\(bridge)\"" }

    private var configJSON: String {
        """
        {
          "mcpServers": {
            "soleil": { "command": "\(bridge)" }
          }
        }
        """
    }

    var body: some View {
        Section {
            LabeledContent("MCP 命令") {
                Text(bridge)
                    .font(.caption.monospaced())
                    .textSelection(.enabled)
                    .lineLimit(2)
                    .truncationMode(.middle)
            }
            HStack {
                Button(copied == "claude" ? "已复制" : "复制 Claude Code 命令") { copy(claudeCommand, as: "claude") }
                Button(copied == "json" ? "已复制" : "复制 JSON 配置") { copy(configJSON, as: "json") }
            }
        } header: {
            Text("Agent 客户端（MCP）")
        } footer: {
            Text("""
            Agent 只能看到你分享的会话：在会话窗口的菜单栏选“会话 › Agent 分享画面”（只读），或“允许 Agent 操作此会话”。\
            Agent 第一次操作前会弹窗问你；操作时窗口有洋红边框和顶部条，你一按键或点击它就暂停，⌃⌥⌘. 立即停止。\
            不限时长，你停止分享或会话重连、断开时结束。截图不经过本机剪贴板，操作记录在 ~/Library/Logs/Soleil/ai-actions.jsonl。\
            接入其它 Agent（Codex、Cursor、Antigravity 等）见 docs/MCP接入说明.md。
            """)
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }

    private func copy(_ text: String, as key: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copied = key
        Task {
            try? await Task.sleep(for: .seconds(2))
            if copied == key { copied = nil }
        }
    }
}

/// Agents remembered from an approval panel: their operations skip the confirmation.
struct RememberedAgentsSection: View {
    private let memory = AgentMemory.shared
    @State private var page = 0

    var body: some View {
        Section("记住的 Agent") {
            if memory.remembered.entries.isEmpty {
                Text("没有").foregroundStyle(.secondary)
            }
            let paging = Paging(total: memory.remembered.entries.count, size: Paging.listSize, requested: page)
            ForEach(Array(memory.remembered.entries.page(paging))) { entry in
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.identity.name.isEmpty ? "Agent 客户端" : entry.identity.name)
                        Text(entry.identity.executable)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .help(entry.identity.executable)
                    }
                    Spacer()
                    Button("忘记") { memory.forget(entry.identity) }
                }
            }
            PageBar(page: $page, paging: paging)
        }
    }
}
