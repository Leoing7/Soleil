<p align="center">
  <img src="assets/soleil-icon.svg" width="128" height="128" alt="Soleil">
</p>

<h1 align="center">Soleil</h1>

<p align="center">远程桌面与 SSH 工具 · Remote desktop &amp; SSH toolkit</p>

Soleil 把远程桌面和日常 SSH 工作放进一个应用：连 Windows、Mac 和 Linux 的桌面；
管理 SSH 主机、开终端、建隧道和代理、传文件、看服务器状态。Windows 版连 Windows 时，还能把远程程序当本机窗口用（RemoteApp，测试功能）。密码只放在系统钥匙串或凭据管理器里。

## 下载

安装包发布在 [Releases](https://github.com/Leoing7/Soleil/releases)，每个文件都附有 SHA-256 校验值。目前已发布 macOS 和 Windows 版，Linux 安装包随后发布。

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| macOS 15+（Apple 芯片） | `Soleil-<版本>-macos-arm64.dmg` | 打开后把 Soleil 拖进「应用程序」；未经 Apple 公证，第一次打开会被拦下，放行方法见下 |
| Windows 10/11 | `Soleil-Setup-<版本>.exe` | 装在当前用户目录，不需要管理员权限；SmartScreen 拦的话点「更多信息 → 仍要运行」 |
| Linux | — | 适配中 |
| iOS / Android | — | 从 `mobile` 分支自行构建 |

**macOS 放行**：先双击打开一次，再到「系统设置 → 隐私与安全性」点「仍要打开」；或者在终端运行

```sh
xattr -dr com.apple.quarantine /Applications/Soleil.app
```

## 代码在哪个分支

| 分支 | 内容 |
| --- | --- |
| [`main`](https://github.com/Leoing7/Soleil/tree/main) | 本说明 |
| [`macos`](https://github.com/Leoing7/Soleil/tree/macos) | macOS 原生版：Swift / SwiftUI，会话引擎是打过补丁的 FreeRDP 3.33.1 |
| [`desktop`](https://github.com/Leoing7/Soleil/tree/desktop) | Windows 和 Linux 版：Electron，Windows 上用系统自带的远程桌面客户端 |
| [`mobile`](https://github.com/Leoing7/Soleil/tree/mobile) | iOS 和 Android 版，与桌面版共用核心代码 |

各分支的 README 写了怎么构建和测试。

## English

Soleil is a remote desktop and SSH toolkit (RemoteApp is a beta feature of the Windows app). The macOS app is native Swift with a
patched FreeRDP engine (branch `macos`); Windows and Linux share an Electron app (branch
`desktop`); the iOS and Android apps are in branch `mobile`. Installers are published on the
[Releases](https://github.com/Leoing7/Soleil/releases) page; the macOS and Windows installers are out, Linux follows. The macOS build is not notarized:
allow it once under System Settings › Privacy & Security, or remove the quarantine flag as
shown above.

## 许可证 · License

[Apache License 2.0](LICENSE). 各分支的 `THIRD_PARTY_NOTICES.md` 列出了用到的第三方组件及其许可证。
