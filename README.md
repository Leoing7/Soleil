# Soleil 手机版（iOS / Android）

这个分支是 [Soleil](https://github.com/Leoing7/Soleil) 的 iOS 和 Android 版：随身管理 SSH 主机、开终端、传文件、看服务器状态，
也能把远程桌面交给手机上已装的 RDP 客户端打开。

手机版和桌面版共用同一个核心（`src/`）和同一份界面代码（`mobile/web/`），所以这个分支里也带着一份 Electron 桌面版的代码。
桌面版的开发在 `desktop` 分支进行，共用部分的改动会同步到这里。

| 目录 | 内容 |
| --- | --- |
| `ios/` | iOS 应用（SwiftUI，Xcode 工程 `SSHDeck.xcodeproj`），SSH 用的是内置的 SwiftNIO SSH |
| `android/` | Android 应用，用 nodejs-mobile 在手机上运行共用核心 |
| `mobile/web/` | 两个平台共用的界面 |
| `src/`、`test/` | 共用核心和它的测试（与桌面版相同） |

## iOS

需要 Xcode、iOS 17 以上的设备或模拟器，以及 Node.js 22 以上。

```sh
npm ci --ignore-scripts
open ios/SSHDeck.xcodeproj
```

构建时 Xcode 会运行 `mobile/scripts/sync-web.cjs`，把共用界面复制进应用。在真机上运行需要在 Xcode 里选你自己的开发者团队来签名。

## Android

调试 APK 适用于 Android 7.0（API 24）以上的 arm64 设备。构建需要 JDK 17、Node.js 22 以上、Android SDK 37、NDK 29.0.14206865、CMake 3.31.6 和 Android 调试密钥库（`~/.android/debug.keystore`，Android Studio 第一次构建时会自动生成）。

```sh
export JAVA_HOME=<JDK 17 的目录>
export ANDROID_HOME="$HOME/Library/Android/sdk"
npm ci --ignore-scripts
bash android/build.sh
```

构建脚本严格校验依赖，生成 `android/build/outputs/` 下的调试 APK。缺少 Node 运行库时会下载并校验官方的 nodejs-mobile 包，也可以用
`bash android/build.sh /绝对路径/nodejs-mobile-v18.20.4-android.zip` 指定已下载的官方 ZIP。

安装到设备：

```sh
adb install -r android/build/outputs/<生成的 APK 文件名>
```

## 测试

```sh
npm test
```

跑的是共用核心的测试，全部用本地假 sshd，不碰真实服务器。`test/android-*.cjs` 是 Android 的冒烟和集成测试，需要模拟器或真机，用法见各文件开头。

## 许可证

Apache License 2.0，见 [LICENSE](LICENSE)。用到的第三方组件见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
