# Soleil MCP（第二版：分享与操作）

Agent（Claude Code、Codex、Cursor、Antigravity、Hermes 等）通过 MCP 查看用户**主动分享**的远程桌面；
用户选“允许 Agent 操作此会话”并在弹窗里批准后，还能点击、输入和按键。接入方法见
[MCP接入说明.md](MCP接入说明.md)。界面文字一律说 Agent，不说 AI。

## 组成

| 部分 | 位置 | 作用 |
| --- | --- | --- |
| `soleil-mcp` | `Soleil.app/Contents/Helpers/soleil-mcp`（`MCPBridge/main.swift`） | AI 客户端启动的 stdio 服务端。把 stdin/stdout 原样转到 App 的本地套接字；App 没运行时先 `open -g` 启动它。日志只写 stderr。 |
| 本地套接字 | `~/Library/Application Support/Soleil/MCP/mcp.sock`（目录 0700，套接字 0600） | `MCPSocketServer`：只接受同一用户的进程（`getpeereid`），每个连接一个 MCP 客户端，换行分隔的 JSON-RPC，请求可并发、乱序回复。 |
| 协议 | `MCPProtocolSession` | `initialize` / `ping` / `tools/list` / `tools/call`。客户端自报的名字只用于显示，不参与授权。 |
| 分享 | `AIShareController`（App）、`AIShareBook`（Core） | 记录分享和截图记录。 |
| 取帧 | 引擎控制命令 `capture` | 同 `screenshot` 写 BMP 到会话私有控制目录，但输出被抑制时回 `screen-paused`、RemoteApp 下回 `unsupported`，成功回执带 `width`、`height`、`layout`（桌面缓冲代数，改尺寸或重连就变）、`frame`（绘制计数）、`ms`。 |

## 分享规则

- 入口：会话菜单栏“会话 › Agent 分享画面（只读）/ 允许 Agent 操作此会话… / 立即停止 Agent 操作”（引擎热键 `ai-share`、`ai-control`、`ai-stop` = ⌃⌥⌘.）、程序坞菜单、菜单栏太阳图标。设置 › 安全 › Agent 客户端（MCP）给出命令和配置。
- 只分享已连接的完整桌面会话；远程程序（RemoteApp）和 Mac 程序窗口（裁剪模式）不能分享。
- 不限时长，直到用户停止。分享绑定 `live.id`：引擎开始重连、会话结束或重开（含切换画质）时立即停止，并在会话窗口上方提示。
- 分享期间菜单栏太阳变实心；每次被查看时（每会话至多 8 秒一次）提示“<客户端> 查看了画面”。
- 截图路径不碰本机剪贴板、不激活 Finder、不切焦点；BMP 读完即删。交付图片前再次检查分享是否仍有效。

## 工具

| 工具 | 参数 | 结果 |
| --- | --- | --- |
| `list_sessions` | 无 | `session_id`（每个 live 会话不同）、设备名、`os`、桌面尺寸 |
| `screenshot` | `session_id`，`max_width`（320–3840，默认 1280），`format`（jpeg/png），`region`（远端像素） | 图片 + JSON：`capture_id`、`image_width/height`、`desktop_width/height`、`region`、`timing_ms`（engine/capture/encode/bytes） |
| `stop_sharing` | `session_id` | AI 主动归还分享 |

错误以工具结果返回（`isError: true`，`error` 为 `not_shared`、`screen_paused`、`busy`、`capture_failed`、`invalid_argument`）。

操作工具：`click`、`move_mouse`、`drag`、`scroll`（坐标是某张截图的像素，必须带 `capture_id`），`type_text`（单行，≤2000 字），`press_keys`（1–6 个键同按，US 键名 → RDP 扫描码）。都可带 `operation_id`。成功回 `{"status":"sent","events":n}`。
新增错误：`stale_capture`、`control_not_allowed`、`unsupported_os`、`approval_denied`、`controlled_by_other_client`、`paused_by_user`、`stopped_by_user`、`not_connected`、`input_failed`、`outcome_unknown`。

## 操作的安全模型

- **两级同意**：先由用户在会话菜单打开“允许 Agent 操作”（分享带 `allowsControl`），某个 MCP 连接第一次调用输入工具时再弹窗（`AIControlApproval`，120 秒无应答即拒绝）。批准只绑定**那一条桥接连接**（`AIShare.controller`）；连接断开、换客户端都要重新批准，另一连接回 `controlled_by_other_client`。
- **引擎授权编号**：批准后 App 发 `ai-grant <n>`，每条 `ai-input` 带同一编号和截图时的 `layout`；编号不符回 `revoked`，布局变了回 `stale-layout`。`ai-revoke` 不排队，立即中断正在发的输入（回执带已发事件数 `sent`），并松开 Agent 按下的键和鼠标键。
- **用户优先**：用户在会话里按键（非重复）、点击或滚轮时，引擎发 `ai-user-input`，App 暂停 Agent 并收回引擎授权，需在顶部条点“继续”。⌃⌥⌘. 由引擎热键 `ai-stop` 直接到 App 停止操作。
- **坐标**：`CaptureGeometry.remotePoint` 按像素中心换算；截图超过 5 分钟、或布局代数变化即 `stale_capture`。
- **去重**：`operation_id` 按“连接:id”记最近 256 个结果。
- **可见**：`AIControlOverlay` 给会话窗口加洋红边框和顶部条（客户端名、当前动作、暂停/继续、停止），点击处画波纹；窗口位置来自引擎 PID 的 `CGWindowList`（不需要权限）。
- **审计**：`~/Library/Logs/Soleil/ai-actions.jsonl`，文本只记长度。
- macOS 远端只读（ProRDP 拖动残影未解决）；RemoteApp 和裁剪模式不能分享。

## SSH 主机工具（第 5 批）

同一个 MCP 服务器还提供 SSH 工具，只对用户在 SSH 工具里打开了“分享给 Agent”的主机有效，别的主机对 Agent 不可见（`not_shared`）。

| 工具 | 作用 | 需要确认 |
| --- | --- | --- |
| `ssh_list_hosts` | 分享的主机：别名、地址、用户、分组、备注、是否已允许操作 | 否 |
| `ssh_run` | 运行一条 sh 命令（无终端，stderr 并入输出，最多 256 KB，保留末尾），1–300 秒超时 | 是 |
| `ssh_list_dir` / `ssh_read_file` | `ls -la`；读文本文件开头（默认 256 KB，最多 1 MB，二进制拒绝） | 否 |
| `ssh_write_file` | 写 UTF-8 文本（最多 1 MB）：`create` 不覆盖已有文件，`overwrite`，`append` | 是 |
| `container_list` / `container_logs` | Docker / Podman 列表和日志 | 否 |
| `container_action` | 启动、停止、重启容器 | 是 |
| `tunnel_list` / `tunnel_set` | 分享主机上已保存的隧道；开关隧道 | 开关要 |
| `job_list` / `job_output` | 后台任务和它的输出 | 否 |
| `job_start` / `job_stop` | 用 nohup 开始后台任务；停止（TERM，2 秒后 KILL） | 是 |

- 路径必须是绝对路径或以 `~/` 开头。值都放在 `/bin/sh -s` 的标准输入里，不经过登录 shell。
- 每条 MCP 连接在每台主机上的第一项操作弹窗确认（120 秒无应答即拒绝）；批准只对那条连接和那台主机有效，连接断开即失效。
- Agent 的命令从不弹密码框：主机要能用密钥、已保存的密码或已打开终端的登录直接连上。
- 用户关掉“分享给 Agent”、在主机页点“停止”或在菜单栏点“停止 Agent 操作”，会收回批准并取消正在跑的命令（`stopped_by_user`）；`ssh_run` 运行时把 shell 的进程号记在主机的 `~/.soleil/run/<编号>`，停止或超时会结束这个命令和它启动的进程。同一连接对同一主机并行发来的多项操作只弹一次确认。
- 每项操作写进操作记录（SSH › 操作记录，执行者是 Agent 的名字）。

## 记住的 Agent 和自动分享

- 批准弹窗里勾“记住这个 Agent，以后不再询问”：记下启动桥接程序的那个程序（跳过 sh、zsh、env 等）和客户端自报的名字，存在 `~/Library/Application Support/Soleil/MCP/remembered-agents.json`。之后它在会话和主机上操作都不再弹窗，但仍只能碰用户分享的会话和主机。同一用户的其它程序可以冒充，所以这只省确认，不扩大范围。设置 › 安全 › 记住的 Agent 可逐个忘记。
- 设备编辑 › 安全与网络 › Agent › 连接后：`分享画面` 或 `分享并允许操作`，每次连上（含重连）自动分享这台设备的桌面会话；用户手动停止后，到下次连接前不再自动分享。
