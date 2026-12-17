#!/bin/bash
# Shared settings for Soleil build scripts. Source this file, do not run it.

set -euo pipefail

SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd "$SCRIPTS/.." && pwd -P)"
BUILD="$ROOT/build"

# Homebrew is not on PATH in non-interactive SSH sessions.
export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

# Oldest macOS supported by the exported arm64 app and its dependencies.
TARGET_MACOS=15.0
BUILD_JOBS="${SOLEIL_BUILD_JOBS:-4}"
[[ "$BUILD_JOBS" =~ ^[1-9][0-9]*$ ]] || { echo "SOLEIL_BUILD_JOBS must be a positive integer" >&2; exit 1; }

# Layout inside Soleil.app/Contents
HELPER_APP_NAME="SoleilSession.app"
HELPER_EXEC_NAME="sdl3-freerdp"
HELPER_BUNDLE_ID="io.github.leoing7.soleil.Session"
HELPER_RPATH="@executable_path/../../../../Frameworks"

DERIVED_DATA="$BUILD/DerivedData.noindex"
EXPORT="$BUILD/export.noindex"
CHECKS="$BUILD/checks.noindex"
ENGINE_STAGE="$BUILD/engine.noindex"    # Helpers/ + Frameworks/ ready to embed
FREERDP_BUILD="$BUILD/freerdp"          # CMake build tree
FREERDP_INSTALL="$BUILD/freerdp-install" # CMake install prefix

log()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m  ✓\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

require_tool() {
  command -v "$1" >/dev/null 2>&1 || die "缺少工具 $1（请先运行：brew install $2）"
}

# Save old build outputs so interrupted rebuilds cannot be used as current output.
archive_build_output() {
  local path="$1" parent="${2:-$BUILD}" archive
  [ -e "$path" ] || return 0
  archive="$parent/_rubbish/$(date +%F)/builds.noindex"
  mkdir -p "$archive"
  archive="$(mktemp -d "$archive/${path##*/}.XXXXXXXX")"
  mv "$path" "$archive/"
}

# CMake may use Homebrew build tools, but library/include/package discovery
# goes through the private prefix and the selected macOS SDK.
use_private_dependencies() {
  local prefix="$1"
  unset CMAKE_PREFIX_PATH CMAKE_LIBRARY_PATH CMAKE_INCLUDE_PATH CMAKE_FRAMEWORK_PATH CMAKE_MODULE_PATH
  unset PKG_CONFIG_PATH PKG_CONFIG_SYSROOT_DIR CPATH C_INCLUDE_PATH CPLUS_INCLUDE_PATH OBJC_INCLUDE_PATH LIBRARY_PATH
  unset CFLAGS CXXFLAGS CPPFLAGS LDFLAGS
  export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig:$prefix/share/pkgconfig"
  PRIVATE_CMAKE_ARGS=(
    -DCMAKE_OSX_ARCHITECTURES=arm64
    -DCMAKE_OSX_DEPLOYMENT_TARGET="$TARGET_MACOS"
    -DCMAKE_OSX_SYSROOT="$SDKROOT"
    -DCMAKE_PREFIX_PATH="$prefix"
    -DCMAKE_IGNORE_PREFIX_PATH='/opt/homebrew;/usr/local;/opt/local'
    -DCMAKE_FIND_USE_PACKAGE_REGISTRY=OFF
    -DCMAKE_FIND_USE_SYSTEM_PACKAGE_REGISTRY=OFF
    -DCMAKE_FIND_USE_CMAKE_ENVIRONMENT_PATH=OFF
    -DPKG_CONFIG_USE_CMAKE_PREFIX_PATH=OFF
  )
}

# Write Info.plist, PkgInfo and the icon of the helper bundle $1 from Helper/
# (engine version $2). stage_engine.sh and package_app.sh both use it, so a
# changed template reaches the app without rebuilding FreeRDP.
engine_git_commit() {
  local executable="$1"
  "$executable" /version 2>/dev/null | sed -nE 's/^This is FreeRDP version .*\(([[:xdigit:]]{7,40}(-dirty)?)\)$/\1/p' || true
}

write_helper_metadata() {
  local helper="$1" version="$2" commit="${3:-}"
  mkdir -p "$helper/Contents/Resources"
  sed -e "s|__EXEC__|$HELPER_EXEC_NAME|g" \
      -e "s|__BUNDLE_ID__|$HELPER_BUNDLE_ID|g" \
      -e "s|__VERSION__|$version|g" \
      -e "s|__ENGINE_COMMIT__|$commit|g" \
      "$ROOT/Helper/Info.plist" > "$helper/Contents/Info.plist"
  plutil -lint "$helper/Contents/Info.plist" >/dev/null || die "Helper/Info.plist 不是有效的 plist"
  printf 'APPL????' > "$helper/Contents/PkgInfo"
  if [ -f "$ROOT/Helper/Session.icns" ]; then
    cp "$ROOT/Helper/Session.icns" "$helper/Contents/Resources/Session.icns"
    /usr/libexec/PlistBuddy -c "Add :CFBundleIconFile string Session" "$helper/Contents/Info.plist"
  fi
}

# Ad-hoc sign the helper bundle $1 (its dylibs live outside it, in Frameworks/).
sign_helper() {
  codesign --force --sign - --timestamp=none --identifier "$HELPER_BUNDLE_ID" "$1" >/dev/null 2>&1 \
    || die "签名失败：$1"
}

# True if the file is a Mach-O binary.
is_macho() {
  file -b "$1" 2>/dev/null | grep -q 'Mach-O'
}

# Print the LC_ID_DYLIB of a dylib (empty for executables).
dylib_id() {
  otool -D "$1" 2>/dev/null | sed -n '2p'
}

# Print the dependency install names of a Mach-O file (excluding its own id).
dylib_deps() {
  local file="$1" id
  id="$(dylib_id "$file")"
  otool -L "$file" | tail -n +2 | awk '{print $1}' | while read -r dep; do
    [ -n "$id" ] && [ "$dep" = "$id" ] && continue
    echo "$dep"
  done
}

# Print the LC_RPATH entries of a Mach-O file.
rpaths_of() {
  otool -l "$1" | awk '/cmd LC_RPATH/{f=1;next} f&&/ path /{print $2; f=0}'
}

# Print the minimum macOS version a Mach-O file declares.
minos_of() {
  otool -l "$1" | awk '
    /cmd LC_BUILD_VERSION/{b=1;next}
    b && / minos / && !minos { minos=$2 }
    /cmd LC_VERSION_MIN_MACOSX/{v=1;next}
    v && / version / && !minos { minos=$2 }
    END { if (minos) print minos }'
}

# version_le A B: true if version A <= version B (dotted numbers).
version_le() {
  awk -v a="$1" -v b="$2" 'BEGIN{
    na=split(a,x,"."); nb=split(b,y,".");
    n=(na>nb)?na:nb;
    for(i=1;i<=n;i++){ xi=(i<=na)?x[i]+0:0; yi=(i<=nb)?y[i]+0:0;
      if(xi<yi) exit 0; if(xi>yi) exit 1 }
    exit 0 }'
}
