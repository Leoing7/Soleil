# Soleil for macOS

This branch holds the native macOS app of [Soleil](https://github.com/Leoing7/Soleil): a
remote desktop, RemoteApp and SSH toolkit written in Swift and SwiftUI, with a patched
FreeRDP 3.33.1 SDL3 client as its session engine.

> Soleil was called LeoRDP before it was published. On its first start Soleil copies an
> earlier LeoRDP's settings, devices, SSH hosts and tunnels to its own folders (the old copies
> stay), keeps using the passwords LeoRDP saved in the Keychain and still opens `leordp://` links.

## Features

- Device library for Windows, macOS (ProRDP) and Linux (xrdp) servers,
  with several routes per device (direct, SSH tunnel, jump host) and automatic route choice.
- RemoteApp: remote Windows programs as their own Mac windows, with Dock icons and a
  scanner for the server's Start menu.
- SSH tools: hosts from `~/.ssh/config`, terminals (SwiftTerm), tunnels and proxies,
  SFTP file windows with resumable transfers, host monitor, containers and background jobs.
- Wake-on-LAN, nearby device discovery, `.rdp` file import and export, iCloud sync of
  the device list (never of passwords), Shortcuts and `soleil://` links.
- An optional MCP server so agents can look at desktop sessions and SSH hosts the user
  has explicitly shared (`docs/MCP.md`).

Passwords live only in the Keychain. They reach the engine on stdin and ssh through a
private askpass socket, never through arguments, environment variables, files or logs.

## Requirements

- Apple silicon Mac, macOS 15 or later.

## Download

Prebuilt DMGs are attached to the
[Releases](https://github.com/Leoing7/Soleil/releases). They are ad-hoc signed, not
notarized, so Gatekeeper blocks the first launch. Either open the app once, then choose
**Open Anyway** in System Settings › Privacy & Security, or remove the quarantine flag:

```sh
xattr -dr com.apple.quarantine /Applications/Soleil.app
```

Check the download against the `.sha256` file published with each release.

## Build from source

Xcode and these tools are needed:

```sh
brew install cmake ninja pkgconf xcodegen
```

The engine is FreeRDP 3.33.1 with the patches in `patches/`. Put a FreeRDP checkout next to
this one (or point `FREERDP_SRC` at it) and apply them:

```sh
git clone https://github.com/FreeRDP/FreeRDP.git ../FreeRDP
git -C ../FreeRDP checkout -b soleil 3.33.1
git -C ../FreeRDP am "$PWD"/patches/*.patch
```

Then build everything (dependencies, engine, unit tests, app, bundle checks):

```sh
scripts/package_app.sh --rebuild-engine
```

The result is `build/export.noindex/Soleil.zip`. `scripts/make_dmg.sh` then wraps the same
app in `Soleil-<version>-macos-arm64.dmg` with a `.sha256` file, as attached to releases.

- `scripts/build_deps.sh` downloads the dependency sources listed in `scripts/deps.lock`,
  checks their SHA-256 and builds them for arm64 with a macOS 15.0 deployment target. They
  are cached under `~/Library/Caches/Soleil/`; set `SOLEIL_DEPS_CACHE` to use another
  folder, or `SOLEIL_DEPS_SOURCES` to a folder of the original archives for an offline build.
- `scripts/verify_bundle.sh build/export.noindex/Soleil.zip` re-runs the bundle checks
  (architecture, deployment target, linkage, signatures) on a fresh extraction.
- `Soleil.xcodeproj` is generated from `project.yml` by `scripts/generate_xcodeproj.sh`;
  do not edit it by hand.
- The app and session icons are drawn by `swift scripts/render_icon.swift`.

Unit tests:

```sh
cd Packages/SoleilCore && swift test
```

The per-device session apps behind the Dock icons have their own tests. They need the engine
staged in `build/engine.noindex` and check signing and library loading with FreeRDP's offline
`/version` command, without opening Soleil or connecting anywhere:

```sh
scripts/generate_xcodeproj.sh
xcodebuild -project Soleil.xcodeproj -scheme SessionDockTests -configuration Debug test
```

## Layout

| Path | What |
| --- | --- |
| `App/` | SwiftUI app: views, view models, theme |
| `Packages/SoleilCore/` | UI-free logic (models, storage, argument builder, SSH and SFTP, engine control) and all unit tests |
| `Helper/` | Template of the nested session app that wraps the engine |
| `DockProxy/`, `DockSupport/` | Dock icons for RemoteApp windows |
| `MacAgent/` | Agent copied to a remote Mac to stream single program windows |
| `MCPBridge/` | stdio bridge for MCP clients |
| `Vendor/SwiftTerm/` | Terminal emulator ([SwiftTerm](https://github.com/migueldeicaza/SwiftTerm), MIT) |
| `patches/` | FreeRDP changes, to apply on top of the 3.33.1 tag |
| `scripts/` | Build, packaging and icon scripts |

## License

Apache License 2.0, see [LICENSE](LICENSE). Third-party components and their licenses are
listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

ProRDP, Windows and other product names belong to their owners; Soleil is not affiliated
with them.
