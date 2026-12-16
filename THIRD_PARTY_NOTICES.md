# Third-party notices

Each component keeps its own license. The full texts ship with the packages in
`node_modules/` after `npm ci`, and with the vendored sources in this repository.

## Desktop app (Electron)

| Component | Version | License |
| --- | --- | --- |
| [Electron](https://github.com/electron/electron) (with Chromium and Node.js) | 45.3.2 | MIT, plus the licenses listed in its `LICENSES.chromium.html` |
| [@xterm/xterm](https://github.com/xtermjs/xterm.js) | 6.0.0 | MIT |
| [@xterm/addon-fit](https://github.com/xtermjs/xterm.js) | 0.11.0 | MIT |
| [ssh2](https://github.com/mscdex/ssh2) | 1.17.0 | MIT |
| asn1 | 0.2.6 | MIT |
| bcrypt-pbkdf | 1.0.2 | BSD-3-Clause |
| safer-buffer | 2.1.2 | MIT |
| tweetnacl | 0.14.5 | Unlicense |
| [tar](https://github.com/isaacs/node-tar) | 7.5.22 | BlueOak-1.0.0 |
| minipass, chownr, yallist | 7.1.3, 3.0.0, 5.0.0 | BlueOak-1.0.0 |
| @isaacs/fs-minipass | 4.0.1 | ISC |
| minizlib | 3.1.0 | MIT |

## Mobile apps (`mobile` branch)

| Component | License | Use |
| --- | --- | --- |
| [nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile) | MIT, plus the Node.js licenses | Runs the shared core on Android |
| [SwiftNIO SSH](https://github.com/apple/swift-nio-ssh) (vendored in `ios/Packages/SwiftNIOSSH`) | Apache-2.0 | SSH on iOS |
| [SwiftNIO](https://github.com/apple/swift-nio), [Swift Crypto](https://github.com/apple/swift-crypto), [Swift Atomics](https://github.com/apple/swift-atomics) | Apache-2.0 | Swift packages used by the iOS app |
| [AndroidX WebKit, Biometric](https://developer.android.com/jetpack/androidx) | Apache-2.0 | Android libraries |
| [ZXing core](https://github.com/zxing/zxing) | Apache-2.0 | QR codes for pairing |
