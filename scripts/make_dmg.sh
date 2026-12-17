#!/bin/bash
# Wrap the exported app in a drag-to-install disk image for a release.
#   build/export.noindex/Soleil.app → build/export.noindex/Soleil-<version>-macos-arm64.dmg (+ .sha256)
#
# Run scripts/package_app.sh first; this script only packages what it exported.
# Usage: scripts/make_dmg.sh

source "$(dirname "$0")/common.sh"

require_tool hdiutil
APP="$EXPORT/Soleil.app"
[ -d "$APP" ] || die "未找到 $APP，请先运行 scripts/package_app.sh"
codesign --verify --deep --strict "$APP" || die "Soleil.app 签名校验失败"

version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist")"
name="Soleil-$version-macos-arm64"
dmg="$EXPORT/$name.dmg"

staging="$(mktemp -d "$BUILD/dmg-staging.XXXXXXXX")"
mount_point=""
cleanup() {
  [ -n "$mount_point" ] && hdiutil detach -quiet "$mount_point" 2>/dev/null || true
  archive_build_output "$staging"
}
trap cleanup EXIT

log "1/3 准备磁盘映像内容"
ditto "$APP" "$staging/Soleil.app"
ln -s /Applications "$staging/Applications"

log "2/3 生成 $name.dmg"
archive_build_output "$dmg" "$EXPORT"
archive_build_output "$dmg.sha256" "$EXPORT"
hdiutil create -quiet -volname "Soleil $version" -srcfolder "$staging" \
  -fs APFS -format ULFO -ov "$dmg"
hdiutil verify -quiet "$dmg" || die "磁盘映像校验失败"

log "3/3 挂载检查"
mount_point="$(mktemp -d "$BUILD/dmg-mount.XXXXXXXX")"
hdiutil attach -quiet -readonly -nobrowse -mountpoint "$mount_point" "$dmg"
codesign --verify --deep --strict "$mount_point/Soleil.app" || die "映像里的 Soleil.app 签名校验失败"
[ "$(readlink "$mount_point/Applications")" = /Applications ] || die "映像里缺少 Applications 快捷方式"
mounted_version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$mount_point/Soleil.app/Contents/Info.plist")"
[ "$mounted_version" = "$version" ] || die "映像里的版本号不对：$mounted_version"
hdiutil detach -quiet "$mount_point"
rmdir "$mount_point"
mount_point=""

(cd "$EXPORT" && shasum -a 256 "$name.dmg" >"$name.dmg.sha256")
ok "$name.dmg（$(du -h "$dmg" | cut -f1)）SHA-256 $(cut -d' ' -f1 "$dmg.sha256")"
