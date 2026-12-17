#!/bin/bash
# Builds SoleilAgent.app from MacAgent/ into build/agent.noindex and prints its path. It is rebuilt
# only when its sources change, and the build is deterministic, so the ad-hoc signature that macOS
# ties the agent's Screen Recording and Accessibility permissions to stays the same.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/build/agent.noindex"
APP="$OUT/SoleilAgent.app"
version="$(cat "$ROOT"/MacAgent/*.swift "$ROOT/MacAgent/Info.plist" | shasum -a 256 | cut -c1-12)"
current="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP/Contents/Info.plist" 2>/dev/null || true)"
if [ "$current" = "$version" ] && codesign --verify --strict "$APP" 2>/dev/null; then
  echo "$APP"
  exit 0
fi
mkdir -p "$OUT"
rm -rf "$APP.part"
mkdir -p "$APP.part/Contents/MacOS"
env -u SDKROOT xcrun --sdk macosx swiftc -swift-version 5 -O -whole-module-optimization \
  -target arm64-apple-macos15.0 -o "$APP.part/Contents/MacOS/SoleilAgent" "$ROOT"/MacAgent/*.swift >&2
sed "s/__VERSION__/${version}/" "$ROOT/MacAgent/Info.plist" > "$APP.part/Contents/Info.plist"
codesign --force --sign - --identifier io.github.leoing7.soleil.Agent --timestamp=none "$APP.part" >&2
rm -rf "$APP"
mv "$APP.part" "$APP"
echo "$APP"
