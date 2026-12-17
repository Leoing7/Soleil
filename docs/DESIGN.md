# SSH Deck 设计说明

一个用 Electron 写的 SSH 工具，macOS 和 Windows 两个版本共用一套代码。

## 1. 要解决的事

| 功能 | 对应的 ssh 命令 | 说明 |
|---|---|---|
| 主机管理 | `~/.ssh/config` | 保存主机、端口、用户、认证方式、跳板机；可以从 `~/.ssh/config` 一键导入 |
| 终端 | `ssh host` | 多标签终端（xterm.js），关掉窗口会话也不断，重新打开窗口能接着用 |
| 本地转发 | `ssh -L` | 本机端口 → 经 SSH → 远端可达的地址 |
| 远程转发（反向隧道） | `ssh -R` | 远端端口 → 经 SSH → 本机可达的地址 |
| 动态代理 | `ssh -D` | 本机开一个 SOCKS5 / HTTP / 混合代理端口，流量从远端出去；附带 PAC 文件 |
| 反向代理 | `ssh -R port`（OpenSSH 7.6+ 的远程动态转发） | 在远端开一个 SOCKS5/HTTP 代理端口，流量从本机出去。典型用途：让没有外网的实验室服务器借本机网络 `pip install` |
| 跳板机 | `ssh -J` | 主机可以指定另一台主机做跳板，可以多级 |
| SFTP 文件 | `sftp` / `scp` | 浏览、上传（含拖拽）、下载、新建文件夹、重命名、删除；多标签、多窗口、文件夹项数与大小 |
| 密钥 | `ssh-keygen` / `ssh-copy-id` | 列出 `~/.ssh` 下的密钥、生成 ed25519/RSA/ECDSA 密钥、把公钥装到服务器（POSIX 和 Windows OpenSSH）；一键免密登录：装公钥后用该密钥单独登录一次，成功才把主机改为私钥认证 |
| 执行命令 | `ssh host cmd` | 在主机上跑一条命令看输出 |
| 登录后执行 | `ssh -t host 'sudo -i'` | 每台主机可设一串指令，打开终端后按顺序自动输入 |
| 切换用户 | `sudo -i` / `su leo` | 每台主机可按用户名保存切换用户的密码；终端里执行 sudo、su、doas 后出现密码提示时自动输入（每条命令一次，20 秒内有效，不写入操作记录） |
| 笔记本 | — | 指令、密码、笔记，按主机分组，指令和密码一键输入终端 |
| 操作记录 | shell history | 终端指令、文件传输、文件操作，存在执行它们的那台机器上 |

隧道可以设置"开机自动建立"，断线后按 1、2、5、10、20、30、60 秒退避自动重连；
电脑睡眠唤醒后立即重连。每条隧道显示状态、当前连接数和累计流量。

## 2. 进程结构

```
┌ 界面（可以随时关掉） ────────────────────────────────────┐
│ Electron 主进程：窗口、托盘、配置存储、开机自启            │
│ 渲染进程：页面（原生 JS，无框架、无打包步骤）              │
└──────────────┬──────────────────────────────────────────┘
               │ 本机 IPC：macOS 用 unix socket（0600），Windows 用命名管道；
               │ 连上后先校验随机 token
┌──────────────┴ 核心进程 core（纯 Node，常驻） ────────────┐
│ ssh2 连接池（同一主机的隧道/终端/SFTP 共用一条 SSH 连接）   │
│ 隧道与代理、终端会话、SFTP、密钥、主机密钥校验              │
└─────────────────────────────────────────────────────────┘
```

* core 用 Electron 自己的可执行文件以 `ELECTRON_RUN_AS_NODE=1` 启动，不带 Chromium，
  也不需要另装 Node。它是脱离界面的独立进程（detached），界面退出后隧道照样在。
* SSH 协议用纯 JS 的 `ssh2` 库实现，不依赖系统的 `ssh` 命令，也没有原生模块，
  两个平台行为一致。安装时禁用了 ssh2 的可选原生加速模块（`allowScripts`），避免 Electron ABI 问题。
* 界面和 core 版本不一致时（core 代码的哈希不同），界面会让旧 core 退出再拉起新的。
* core 没有任何隧道、终端、传输，并且没有界面连着，30 秒后自己退出。

## 3. 三种运行模式

| 模式 | 运行的进程 | 用途 |
|---|---|---|
| 完整模式 | 主进程 + 渲染进程 + GPU 等 + core | 正常使用 |
| 托盘模式 | 主进程 + core（窗口销毁，不是隐藏） | 托盘里随时开关隧道 |
| **轻量模式** | **只有 core** | 隧道在后台跑，占用最小。再次打开应用就回到完整模式 |

轻量模式下 core 还会：用 `--optimize-for-size` 和较小的 V8 堆运行；没有界面连接时不推送任何状态。
实际内存数字见 README 里的实测。

开机自启：macOS 用登录项（`app.setLoginItemSettings`），Windows 用注册表 Run 项加 `--autostart` 参数。
开机后进入哪种模式可以设置（默认轻量模式）：
主进程启动 → 读取配置、解密密码 → 拉起 core 并把配置交给它 → core 自动建立标记为"开机自动建立"的隧道 →
如果是轻量模式，主进程立即退出。

关窗口时的行为也可以设置：最小化到托盘 / 进入轻量模式 / 完全退出。

## 4. 配置与安全

* 配置在用户数据目录（macOS `~/Library/Application Support/SSH Deck/`，
  Windows `%APPDATA%\SSH Deck\`）的 `config.json`，原子写入。
* 密码、私钥口令单独存在 `secrets.json`，用 Electron `safeStorage` 加密
  （macOS 钥匙串 / Windows DPAPI）。渲染进程永远拿不到明文。
* 主机密钥：先查 `~/.ssh/known_hosts`（支持哈希过的条目），再查应用自己记住的；
  都没有就弹窗显示 SHA256 指纹让你确认；和已记录的不一致直接拒绝连接（防中间人）。
  后台自动建立隧道时遇到未知主机密钥不会自动信任，而是报错等你在界面确认。
* 认证顺序（"自动"模式）：SSH agent → 指定私钥或 `~/.ssh/id_ed25519|id_ecdsa|id_rsa`
  → 键盘交互 / 密码。需要输入的密码、口令会弹窗问，可以选择记住。
* 渲染进程开启 `contextIsolation` + `sandbox`，只通过 preload 暴露的少量接口通信。
* 可以导出 / 导入配置，用于在 Mac 和 Windows 之间同步；密码默认不导出，选择导出时用口令加密（AES-256-GCM，scrypt 派生密钥）。

## 5. 界面

参照 Claude 桌面版的暗色主题：暖灰底色（侧栏 `#1f1e1d`、主区 `#262624`、卡片 `#30302e`），
米白文字，橙色强调色 `#d97757`，圆角、细边框、无多余装饰。
左侧导航：隧道 / 主机 / 终端 / 文件 / 笔记本 / 记录 / 密钥 / 设置（⌘1–8）；侧栏底部显示当前模式和内存占用。

**文件页**：每台机器（本机、各远程机器）各有一组标签页，每个标签记自己的主机、路径、排序、选择和滚动位置；
⌘T 新标签、⌘W 关标签、⌘N 新窗口。独立文件窗口加载同一个 `index.html#files?target&hostId&path`，
渲染进程看到 `#files` 就只挂文件页（`FILES_ONLY`），不弹确认框和通知；主进程的 `send()` 把核心事件广播给所有窗口。
文件夹的「项数」列在列目录后另发一次 `sftp.counts`（目录超过 5000 个时跳过）；「计算文件夹大小」开关和「显示简介」走 `sftp.du`，
在服务器上递归统计，两路并发，结果缓存在标签里，状态栏显示所选项目的合计。无 SFTP 的主机用 `find`/PowerShell 统计。

**笔记本**：`userData/notebook.json`（0600，原子写），由主进程的 `src/shared/notebook.js` 管理。三类：指令、密码、笔记；
可挂在某台机器的某台主机下（`machine` + `hostId`），也可以是通用的。密码用和配置密码同一个 codec（钥匙串 / DPAPI）加密，
只在「显示」「复制」「输入」时由主进程解密：输入由主进程直接写进终端（`source: 'secret'`），复制 45 秒后清空剪贴板，
渲染进程列表里只有 `hasSecret`。终端标签栏右侧的笔记本按钮列出属于当前主机和通用的指令与密码。

**登录后执行**：主机配置的 `startup`（最多 20 条，单条 1000 字）。core 在终端连上后逐条输入：先等新输出出现，再等输出停 400 ms（最长 15 秒）
再输下一条；屏幕最后一行是密码提示时停下来，等用户按回车、对方有新输出后再继续。标签上转圈表示还在执行。
macOS 用隐藏标题栏 + 红绿灯嵌在侧栏里，Windows 用 `titleBarOverlay` 保留原生窗口按钮。

**独立窗口**：文件、系统监控、日志三种，都加载 `index.html#<种类>?target&hostId&path…`，渲染进程按 hash 只挂对应页面（`AUX`），
不弹确认框和通知。监控窗口只开一个，再次打开时主进程发 `nav {add}`，在已有窗口里加一张卡片。
`mon.watch`、`tail.open`、`conn.hold` 是"租约"：主进程记下哪个窗口借了什么，窗口关闭或崩溃时代为释放。

**终端（0.4.0）**：每个标签是一棵分屏树（`{pane}` 或 `{dir, a, b, ratio}`），最多 6 块，每块一个独立会话。
- tmux 托管：core 用 `client.exec('tmux new-session -A -s <名>', { pty })` 代替 shell，先探测有没有 tmux、会话是否已存在；
  会话已存在时不执行「登录后执行」。连接断开（退出码为空）时界面自动重连，接回原会话。OSC 52 写本机剪贴板。
- 当前目录：tmux 的 `pane_current_path` → OSC 7 → shell 进程的目录（会话开时带 `LC_SSHDECK=<sid>` 环境变量，
  Linux 在 `/proc/*/environ` 里找，macOS 用 `ps -E` 和 `lsof`）。用于「在文件窗口打开当前目录」和拖文件进终端上传。
- 输出记录在主进程（`src/main/termlog.js`）：每个会话一个文件，去掉转义序列，回车重绘的行只留最后状态，每行带时间。
  界面运行时（含托盘模式）有效，轻量模式不记。
- 关键词高亮用 xterm 的 decoration，只处理新输出的行；规则在 `settings.terminal.rules`，日志窗口共用。

**文件传输（0.4.0）**：
- 大文件分块并行，记下已连续完成的前缀；连接中断时按 2、5、10、20、30 秒重试，期间连不上服务器也算中断。
  仍失败的传输保留计划，可「继续」，每个文件从已写入的位置接着传（命令通道用 `tail -c +N` 和 `cat >>`）。
- ssh2 的 SFTP 通道断开后，新请求会被挂起而永不回调；`sftpFs` 发请求前先看通道是否还可读，已断就直接报错。
- 打包传输：本机一侧用 node-tar（`tar.c` gzip 1 级 / `tar.x`），服务器一侧 `tar -czf -` / `tar -xzf -`（Windows 用自带的 `tar.exe`）。
  从 stdin 读数据的命令，脚本放在参数里传（`sh -c "$(… | base64 -d)"`），不能经 stdin 送脚本。远程机器的部署包里带 node-tar 的 CommonJS 部分。
  Windows 自带的 `tar.exe` 处理不了系统代码页以外的文件名（打包时崩溃，解包时跳过），它失败时整个传输改为逐个文件。
- 校验：两端各算 SHA-256（服务器上用 `sha256sum`/`shasum`/PowerShell，SFTP-only 的账号读回来算）。
- 服务器间复制经本机 core 中转，流不落盘；两端都能执行命令时可打包。
- root 模式：经 `sudo -k -S` 执行命令通道的全部操作，密码在 stdin 第一行；依次试 `sudo -k -n`、已保存的切换用户密码、登录密码，最后才问。
  `-k` 让 sudo 忽略缓存的凭据、每次都读密码行，否则这一行会落进上传的文件或解包的数据里。
  界面上每次写入前确认。

**系统监控和后台任务（0.4.0）**：
- 每台主机一个常驻采样命令（一个 exec 通道）：Linux 读 `/proc`、`nvidia-smi`，macOS 用 `top`、`vm_stat`、`netstat`，
  Windows 用 PowerShell CIM。速率和百分比由 core 根据前后两次计算。多个窗口看同一台主机共用一个采样命令。只读。
- 后台任务放在服务器的 `~/.ssh-deck-jobs/<id>/`（命令、目录、开始和结束时间、进程号、退出码、日志），用 `nohup setsid` 启动，
  Windows 用 WMI 的 `Win32_Process.Create`。停止时结束整个进程组（macOS 没有 setsid，逐个找子进程）。只列出和管理这里的任务。
- 日志窗口：`tail -n 500 -F`，脚本里另有一个循环读 stdin，通道关闭时一起退出。
- Windows 上的采样和日志不走 stdout，走端口转发（`winLive`，与无 SFTP 时的传输相同）：脚本监听本机回环端口，
  core 经 SSH 连过去，数据原样从这条连接发回，脚本发现连接断开就退出。原因：默认 shell 为 PowerShell 时，
  命令在通道关闭、甚至整个 SSH 连接断开之后仍在服务器上运行（在 Windows 11 上实测），stdout 还会被外层 PowerShell 转码。
  日志脚本自己读文件新增的字节，不用 `Get-Content -Wait`；文件被替换或截短时从头读。

**容器（`src/core/docker.js`，界面在监控窗口的「容器」页 `src/renderer/js/containers.js`）**：
- 只调用服务器上的 `docker` / `podman` 命令，不连 Docker 的 socket 或 API。脚本先找命令：PATH 里的 docker、podman，
  再试 macOS sshd 的 PATH 里没有的位置（`/usr/local/bin`、`/opt/homebrew/bin`、Docker Desktop 自己的目录）。
  Windows 主机不支持（`detect` 为 windows 时直接说明）。
- 一次 exec 跑完一组命令，每段输出用随机标记分隔（`@@<8 位十六进制> sec <名>` … `rc <名> <退出码>`），
  所以一次调用能拿到版本、`ps -a --format '{{json .}}'`、一次 `inspect` 全部容器（重启次数、健康检查、退出码、OOM）和可选的 `stats --no-stream`。
  docker 和 podman 的 JSON 形状不同（标签、端口、名字），解析时两种都认；IPv4 和 IPv6 的同一个发布端口只算一次。
- 容器名和 id 只接受 `[A-Za-z0-9][A-Za-z0-9_.-]*`，镜像名另有一条规则，`since` 只接受时长、日期和 Unix 时间，都在 core 里先查再拼进脚本。
- 操作：start / stop / restart / pause / unpause / kill / rm（运行中的容器删除时加 `-f`），界面上除启动、恢复外都先确认；
  不做 prune、构建镜像、改 compose。每次操作记进操作记录（来源「容器」，智能体发起的记为智能体）。
- root 模式（不在 docker 组时）：与文件的 root 模式相同，`sudo -k -S`，密码在 stdin 第一行，由 `Files._sudo` 取得（试免密、已保存的密码，最后才问）。
  按监控卡片记住，存在监控窗口的 localStorage 里。
- 日志：「最后 N 行」用 `docker logs --tail N | tail -c <上限>`，退出码跟在输出后面；跟踪日志在 `tail.js`，见下一条。
- 跟踪日志：`docker logs -f` 放后台，shell `wait` 它；另一个后台循环读通道的 stdin（先 `exec 3<&0` 存下，后台任务自己的 stdin 是 /dev/null），
  窗口关闭、stdin 结束时结束 docker。容器停止或被删除时 docker 自己退出，脚本往 stderr 写 `LOGEND`，界面显示「日志已结束」而不是报错。
  不用 `kill -0` 轮询：dash 阻塞在 `read` 时不回收子进程，已退出的 docker 仍算存在（MinGit 的 dash 上实测）。
- 容器里的终端：`docker exec -it <名> sh -c 'bash 有就用 bash，否则 sh'`，脚本放在参数里，stdin 留给终端。
  不用 tmux、不执行主机的「登录后执行」，容器里的 sudo / su 提示不自动输入主机上保存的密码。
  root 模式用 sudo 自己的提示（`-p '[sudo] password for %u: '`），只在它是终端的第一段输出时自动输入一次开终端前核对过的密码。
- GPU 进程属于哪个容器：采样脚本对每个占卡进程读 `/proc/<pid>/cgroup`，取其中 64 位十六进制 id 的前 12 位（docker、podman、containerd 的路径都含它）。
  core 在出现新 id 时（至多 30 秒一次，以登录用户身份、不弹密码框）执行 `docker ps` 查名字，从下一个采样起显示；查不到的 id 记为空，不再反复查。
- 端口转发：已发布的端口转到服务器上的 `127.0.0.1:<发布端口>`（绑定了具体地址就用那个地址），未发布的转到容器自己的 IP；
  建一条本地转发隧道（不自动启动），本机端口默认与发布端口相同（小于 1024 时加 10000）；已有相同目标的隧道就直接启动它，启动失败则删掉刚建的。
- 列表每 10 秒刷新一次（窗口在前台且停在「容器」页时），每次带资源占用。

**本地编辑与文件夹同步（0.4.0，仅本机直接连接的主机）**：
- 本地编辑在主进程（`src/main/edits.js`）：下载到 `userData/edit/<随机>/`，用系统默认程序或设置的编辑器打开，
  每 0.8 秒检查修改时间，保存后传回；传回前对比服务器上的修改时间，被别人改过就先问。root 打开的文件每次保存都确认。
- 文件夹同步在 core（`src/core/sync.js`）：.gitignore 写法的规则（内置默认规则 + 本机文件夹里的 `.gitignore`），
  按大小和修改时间（1 秒容差）比较，可选 SHA-256；先出预览，再作为一个传输任务执行；收到的一方把修改时间设成与源相同。
  自动推送用 `fs.watch` 递归监视，监视到改动的文件一律传；定时拉回用定时器。配置存在主机的 `syncs` 里。

## 6. macOS 的本地网络权限

macOS 15 起，访问局域网（包括 ZeroTier 这种虚拟以太网接口）需要"本地网络"权限，
系统按代码签名和**主程序的 Mach-O UUID** 识别应用。所有 Electron 应用的主程序共用同一个 UUID，
导致 ad-hoc 签名的 Electron 应用不弹授权框、直接被拒。
本项目在打包时（afterPack）把主程序的 LC_UUID 改成由 appId 算出的固定值，再 ad-hoc 签名；
Info.plist 里写了 `NSLocalNetworkUsageDescription`。实测这样能正常弹出授权，授权后重新打包也继续有效。

## 7. 远程机器模式

**要解决的事**：拿到一台机器 X 的 SSH 之后，把上面这些功能"搬到 X 上"用——隧道和代理的两端都在 X 上、
走 X 的网络，而且本机关机后照样在 X 上跑。例如在跳板机 arch 上常驻一条到 GPU 机的转发，
或者在 X 上管理它到其它机器的主机、终端和文件。

**做法**：core 本来就是一个只靠 Node + ssh2（纯 JS）的独立进程，所以直接把它部署到 X 上运行。

```
本机界面 ──IPC──► 本机 core ──SSH exec 通道──► X: bridge.js ──unix socket / 命名管道──► X: core（常驻）
                    （认证、跳板、主机密钥确认都复用本机的连接池）            └─ 自己的配置 ~/.ssh-deck/data
```

- **目标系统**：Linux、macOS、Windows（Windows 自带的 OpenSSH 服务端，默认 shell 是 cmd 或 PowerShell 都行）。
  探测时先按 POSIX sh 试，不像再按 PowerShell 试；ssh2 拿到的服务端版本串含 `Windows` 时直接走 Windows。
  Windows 上所有脚本都用 `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand`（UTF-16LE base64）执行，
  超过命令行长度的脚本先传成带 BOM 的 `.ps1` 再 `-File` 执行；错误输出按 GBK 解码。
- **部署**：本机 core 通过 SFTP 把 `core/`、`shared/` 和 ssh2 及其依赖（约 1 MB）传到 X 的
  `~/.ssh-deck/app/`，写一个 `run.sh`（Windows 是 `run.cmd` 和开机自启用的 `start.vbs`）。
  先传到 `app.new/` 再整体替换，升级不会留下半套文件。
- **传文件**：优先 SFTP。打不开 SFTP 时（服务端没装 sftp-server、策略禁用、shell 启动文件往输出里打字把 SFTP 搞坏），
  改走命令通道：把文件写进 exec 通道的 stdin，对方 `sh -c 'umask 077; cat > f.part && mv -f f.part f && echo "SIZE $(wc -c < f)"'`
  （单引号一行，fish、csh 等登录 shell 原样交给 sh）。Windows 的默认 shell 是 PowerShell 时，exec 通道的 stdin/stdout
  会被外层 PowerShell 按文本转手，二进制和大数据会卡死，所以改为：对方 PowerShell 在回环地址开一个临时端口并打印 `PORT n`，
  本机经这条 SSH 连接 `forwardOut` 过去，先发 32 字节随机令牌校验，再收发数据（rexec.js `winTcp`）。
  按回报的字节数核对，gzip 解压时还有 CRC 校验。部署进度里注明「经 SSH 命令通道（无 SFTP）」。
  `SSHDECK_XFER=exec` 可强制走命令通道（测试用）。
- **文件页**同样先试 SFTP，失败则改用 shellfs.js（接口与 SFTP 后端一致，状态栏注明「经 SSH 命令通道（无 SFTP）」）。
  POSIX：列目录用 `find -exec stat`（GNU/busybox 的 `-c`，BSD/macOS 的 `-f`），读写用 `cat`，删除用 `rm -rf` 后再核对。
  Windows：路径沿用 Win32-OpenSSH 的 `/C:/...` 写法，`/` 列出盘符；文件名和报错用 base64 传回，不受控制台代码页影响；
  删除用 .NET `Directory.Delete`，不跟随联接点和符号链接；上传下载走上面的端口转发。
  连接期间记住「无 SFTP」，不再反复尝试。
- **运行时（Node.js ≥ 16）**，部署界面里选，四种来源：
  1. X 上已有的 Node.js（会检查 PATH、`/usr/local/bin`、`/usr/bin`、`~/.nvm`、`~/.local/bin`，Windows 上还有 `Program Files`、nvm-windows、scoop 等）；
  2. **本机下载后上传**（X 无需联网）：本机主进程用 Electron 的 `net.fetch`（走系统代理）从 nodejs.org 或 npmmirror 下载，
     版本从 `index.json` 选，`SHASUMS256.txt` 校验 SHA-256，从 tar.gz / zip 里流式只取出 node 可执行文件，
     gzip 后缓存在 `<userData>/runtimes/`（每个平台每条大版本线只留最新一份）。上传后在 X 上解压、跑 `node -v` 检查；
  3. **远程主机自行下载**：先在 X 上实测一次能不能连上下载源（curl / wget，Windows 上 curl.exe 或 Invoke-WebRequest），
     能连上才让选；X 下载后自己校验 SHA-256，再用 `tar -xzO`（Windows 上 .NET ZipFile）取出 node；
  4. **本机已有的安装包文件**：两边都不能上网时，选一个在别处下好的官方安装包，同目录有 `SHASUMS256.txt` 就一起校验。
  选哪个版本由探测结果决定：glibc ≥ 2.28 用 22.x，更老的 glibc 用 16.x，musl（Alpine）用 unofficial-builds 的 musl 版，
  macOS / Windows 用对应的官方包。新的 node 先放成 `runtime/node.new`，检查通过、旧 core 停下后再换上，
  中途失败时正在运行的远程后台不受影响。装好的 node 在 `~/.ssh-deck/runtime/`，`run.sh` / `run.cmd` 优先用它。
- **连接**：本机 core 在 X 上执行 `sh ~/.ssh-deck/run.sh bridge`（Windows：`cmd /d /c "<home>\.ssh-deck\run.cmd" bridge`）。
  bridge 发现远程 core 没在跑就把它拉起来，然后把 SSH 通道和远程 core 的监听端接起来：
  Unix 上是权限 600 的 unix socket；Windows 上是命名管道 `\\.\pipe\ssh-deck-remote-<路径哈希>`。
  Unix 上 core 脱离会话运行；Windows 的 OpenSSH 会在会话结束时结束会话里的全部进程（job object），
  所以 core 通过 WMI `Win32_Process.Create` 启动，挂在 WMI 服务下，SSH 断开后继续运行。
  第一行回报令牌、版本和平台，之后就是和本地完全一样的 JSON 协议。本机 core 只做转发。
- **配置在 X 上**：远程 core 以"常驻模式"运行，配置存在 X 的 `~/.ssh-deck/data/config.json`。
  手动打开的隧道也会记下来，远程 core 重启后自动恢复，直到你在界面里关掉它。
- **密码**：X 上没有钥匙串，密码只能存成仅本人可读（600）的明文文件，所以界面里会明确提示，
  推荐在 X 上用密钥认证。没存密码时，连接需要密码会弹窗问你（界面开着的时候）。
- **开机自启（可选，默认关）**：Linux / macOS 往用户 crontab 加一行 `@reboot`，不需要 root。
  Windows 先试建开机计划任务（AtStartup，S4U，不存密码；要管理员账号），建不了就退到当前用户的
  `HKCU\...\Run` 启动项（`wscript //B start.vbs`，登录 Windows 时启动）。界面会说清用的是哪种。
  共享服务器上默认不开，卸载时一并删除。
- **界面**：侧栏顶部多一个"在哪台机器上操作"的切换器。切到 X 后，隧道、主机、终端、文件、密钥
  这几页操作的都是 X 上的 core；页面顶部有醒目的提示条，避免和本机弄混。
  终端标签可以同时开本机和各台远程的，标签上标明属于哪台机器。
  **经 X 中转传文件**：切到 X 时，文件页的上传 / 下载在本机和 X 能连到的主机 H 之间进行，分两段：
  本机先把文件经 SFTP（或命令通道）传到 X 的 `<数据目录>/xfer/<16 位随机>/`（`xfer.prepare` 建目录），
  再由 X 的 core 用 `sftp.upload … relay: true` 传给 H；下载反过来。本机的任务显示两段合计进度（总量按 2 倍大小算）和「经 X」；
  X 上的那段标成 relay，不在 X 的任务列表和操作记录里重复出现。结束（成功、失败、取消）后 `xfer.cleanup` 删掉中转目录，
  X 的 core 启动时清理 24 小时前遗留的中转目录。只有常驻模式的远程 core 提供中转目录。
- **管理**：设置页"远程机器"一节可以部署 / 更新 / 停止 / 卸载远程后台，查看它的日志、内存和版本。
  远程后台版本和本机不一致时提示更新：连上时比较版本（`older` / `newer` / 同版本不同构建），较旧时弹出带「更新」的通知，
  切换器上也有「更新后台」。一键更新就是带 `runtime: { mode: 'keep' }` 的重新部署（沿用 X 上现有的 Node.js），完成后自动重连。
- **操作记录**：每台机器的 core 自己记（`<日志目录>/activity.jsonl`，4 MB 轮换，保留一份旧文件，内存里留最近 5000 条），
  所以切到 X 看到的是在 X 上做的操作。三类：
  - 指令：从终端按键还原（`LineCapture`）。用了 Tab、上下键翻历史、光标移动时改用屏幕上的那一行，标「≈」；
    屏幕最后一行是密码提示、在全屏程序里（备用屏幕）、或者是笔记本输入的密码时，一律不记。来源分用户、智能体、执行命令、登录指令、笔记本。
  - 传输：只记文件名（最多列几个）、文件数、字节数、方向、经哪台机器、结果和时间，不记内容。
  - 文件操作：新建文件夹、重命名、删除。
  设置里可以关掉（本机和每台远程机器各自开关）。
- **代理类隧道的风险**：在共享服务器上开反向代理，服务器上的其他用户也能用这个端口借你的网络出去。
  新建反向代理时默认生成用户名和随机密码，并在界面上说明。

## 8. 智能体接入（内置 MCP 服务）

让 Claude Code、Codex、Cursor 这类智能体直接查看和修改网络配置：建隧道、开代理、测连接，必要时在服务器上跑命令。

**放在哪**：MCP 服务跑在 core 里（`src/core/mcp.js`），不是界面进程，所以轻量模式下照样能用。传输方式是 Streamable HTTP（协议 2025-06-18，兼容 2025-03-26 / 2024-11-05），只回 JSON，不开 SSE 流，`POST /mcp`。

**默认是关的**。打开后的几道防线，从外到内：

| 防线 | 默认 | 说明 |
|---|---|---|
| 监听地址 | 127.0.0.1 | 「允许局域网访问」改成 0.0.0.0，此时强制要 API Key |
| Host / Origin 检查 | 开 | 防 DNS rebinding：Host 必须是 127.0.0.1 / localhost，浏览器网页的 Origin 一律拒绝 |
| API Key | 需要 | `Authorization: Bearer sdk_…`（也接受 `X-API-Key`）。Key 存在 secrets 里（`mcp:key`，系统钥匙串加密），不随配置导出；可以重新生成 |
| 权限级别 | 完全管理 | 只读（看主机/隧道/日志/端口）< 可以开关隧道（再加启动/停止/测试连接）< 完全管理（再加增删改主机和隧道）|
| 允许代理 | 关 | 关着时不能新建、修改、启动 -D 代理和反向代理 |
| 允许执行命令 | 关 | `run_command`：在已保存的主机上执行一条命令 |
| 允许操作终端 | 关 | 打开要连续确认两次；还要按机器勾选主机（`terminalHosts: { local: [...], <远程机器 id>: [...] }`），没勾的主机不能开终端，也看不到它的终端 |
| 允许传输文件 | 关 | 打开要确认；只能在 `terminalHosts` 里勾选的主机上列目录、上传、下载 |
| 允许管理容器 | 关 | 只能在 `terminalHosts` 里勾选的主机上列容器、读日志（不确认）和启停、删除容器（每次确认，不能信任） |
| 重要操作需确认 | 开 | 总开关。关闭后，同步执行、服务器间直传和断点续传仍强制确认。轻量模式下，需要确认的操作会被拒绝 |
| 免确认时长 | 10 分钟 | 可选 30 分钟、2 小时、8 小时或直到退出。改动类按会话授权，终端和文件传输分别按会话、机器和主机授权。时长变更清除已有免确认 |
| 终端操作需确认 | 开 | 关闭常规打开和输入的确认。自动输入切换用户密码的输入或登录指令，以及关闭其他会话的终端仍遵循总开关 |
| 文件传输需确认 | 开 | 关闭常规上传和下载的确认。涉及敏感路径或整个主目录的传输仍遵循总开关 |
| 审计 | 一直开 | 每次调用（含认证失败）记入内存缓冲（300 条）和 `logs/mcp-audit.log`（JSONL，2 MB 轮换）。密码字段写成 `***`，按设置跳过提示的调用标为「未询问」 |

**工具**（27 个，都有可选的 `machine` 参数，可以操作远程机器上的 SSH Deck）：

- 只读：`get_status`、`list_hosts`、`list_tunnels`、`get_logs`、`check_port`
- 开关：`start_tunnel`、`stop_tunnel`、`test_host`
- 增删改：`create_host`、`update_host`、`delete_host`、`create_tunnel`（默认建完就启动）、`update_tunnel`、`delete_tunnel`
- 命令：`run_command`
- 终端（需「允许操作终端」且主机已勾选）：`list_terminals`、`open_terminal`、`terminal_send`（文本和/或按键 enter、tab、ctrl-c 等）、
  `terminal_read`（按游标增量读或读最后几行）、`close_terminal`
- 文件（需「允许传输文件」且主机已勾选）：`list_files`、`upload_file`（本机 → 主机）、`download_file`（主机 → 本机）、`transfer_status`。
  本机路径是运行 SSH Deck 的这台电脑。指定 `machine` 时经远程机器中转。常规传输按确认设置处理，可在本会话内按机器和主机授予免确认。
  本机或主机一侧的路径涉及 `.ssh`、`.ssh-deck`、`.gnupg`、`.aws`、`.kube`、`.docker`，或传整个主目录及其上级目录时，按总开关逐次确认。最多等 `waitSeconds` 秒，未完成的传输在后台继续，用 `transfer_status` 查询。
- 容器（需「允许管理容器」且主机已勾选）：`list_containers`（可带资源占用）、`container_logs`（最后若干行，返回末尾 32 KB）、
  `container_action`（start / stop / restart / pause / unpause / kill / remove）。操作前先查一遍容器列表：确认框里显示镜像、状态和 compose 项目，
  不存在、名字有歧义或删除运行中的容器却没给 `force` 时直接拒绝，不弹框；随后按确切的名字执行。三个工具都可带 `sudo`；
  docker 报没有权限时，错误信息提示智能体加 `sudo=true`。`sudo=true` 每个智能体会话对每台主机先问用户一次
  （之后 sudo 会直接用已存的密码，不再问），容器操作本身仍逐次确认。远程机器的后台版本不支持容器时直接说明。

终端工具的细节：
- 能操作选定主机上的所有终端，包括用户自己开的；智能体开的终端在界面标签上带机器人图标，最近 60 秒有智能体输入时高亮。
- 输出转成纯文本（去掉控制序列、处理回车覆盖和退格），一次最多返回 16 KB 末尾；`terminal_send` 发完会等输出稳定再返回，
  并提示还在运行、处于全屏程序或停在密码提示。
- 常规打开和输入按终端确认设置处理。勾选免确认后，同一智能体会话对该机器上的同一主机可在所设时长内操作。关闭其他会话的终端按总开关逐次确认。
- 智能体的输入记进操作记录，来源标为智能体和客户端名；停在密码提示时输入的内容不记。
- 主机启用「自动输入切换用户的密码」时，切换用户（`sudo`、`su`、`doas`）的输入或登录指令按总开关逐次确认。
  只有在一次 `terminal_send` 里连同回车整行发出、经确认的那一行才会自动输入密码；分几次发（先打字、再单独发回车）或从历史记录调出的行不自动输入，智能体会停在密码提示处。

主机和隧道都可以用名字或 id 指定。密码只能写不能读；反向代理没给账号时自动生成一个，只在创建结果里出现一次。

**改配置时谁来写文件**：配置归界面进程管（密码用系统钥匙串加密，core 解不开）。

- 界面连着时，core 通过 RPC 反向请求界面（`gui.cfg`），界面改完再把新配置推回 core。
- 轻量模式下 core 直接改 `config.json` / `secrets.json`：新密码以 `raw:` 形式存，钥匙串加密过的旧条目原样保留，内存里已有的明文密码继续用。下次打开界面时照常读文件，`raw:` 也能读。

**接入方式**（设置页里一键复制，复制出来的才是真实 Key，屏幕上显示的是打码的）：

- Claude Code：`claude mcp add --transport http --scope user ssh-deck http://127.0.0.1:47913/mcp --header "Authorization: Bearer …"`
- Codex：`~/.codex/config.toml` 里 `[mcp_servers.ssh-deck]`，写 `url` 和 `http_headers`
- Cursor：`~/.cursor/mcp.json` 里写 `url` 和 `headers`
- Claude Desktop：它的配置文件只能启动本地程序，所以用自带的 stdio 桥（`src/core/mcp-stdio.js`）。用 SSH Deck 自己的可执行文件加 `ELECTRON_RUN_AS_NODE=1` 运行，转发到 HTTP 端点；SSH Deck 没开时会回一条说明错误
- 其它：给出 curl 测试命令

设置页还有「测试连接」（界面进程按智能体的方式走一遍 initialize + tools/list）、状态（监听中 / 端口被占用 / 最近连过的客户端）和活动列表。

## 9. 目录

```
src/main/      主进程：main.js、core-link.js（拉起/连接 core）、store.js（配置加密）、
               portable.js（导出/导入配置文件）、termlog.js（终端输出记录）、edits.js（本地编辑器）、preload.js
src/core/      core 进程：index.js（IPC 服务）、engine.js、pool.js（连接池/认证/主机密钥）、
               tunnels.js、proxy.js（SOCKS4/5、HTTP、PAC）、terminal.js（会话、登录后执行、tmux）、activity.js（操作记录）、
               sftp.js（文件页、传输）、shellfs.js（经命令通道的文件操作、sudo）、sync.js（文件夹同步）、
               monitor.js（系统监控）、bgjobs.js（后台任务）、tail.js（日志窗口）、docker.js（容器）、keys.js、
               remote.js（部署/连接远程 core，含 Windows 的 PowerShell 脚本）、rexec.js（远程执行与命令通道传输）、bridge.js（在远程机器上运行）、
               mcp.js（内置 MCP 服务）、mcp-stdio.js（给只支持 stdio 的客户端用的桥）
src/shared/    两边共用：rpc.js（按行分隔的 JSON）、paths.js、configstore.js（配置校验与存储）、notebook.js（笔记本）、
               sshconfig.js（解析 ~/.ssh/config）、noderuntime.js（给远程机器准备 Node.js：选版本、下载校验、解包、缓存）
src/renderer/  页面
test/          用 ssh2 自带的服务端搭一个本地假 sshd，自动测试所有隧道和代理类型；fake-mirror.js 是假的 Node.js 下载源；
               docker-test.js 用本机的 sh 和一个假 docker 跑容器脚本
build/         图标、afterPack（改 UUID + 签名）、打包脚本
```
