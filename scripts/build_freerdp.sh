#!/bin/bash
# Build the FreeRDP 3.33.1 SDL3 client (the 3.33.1 tag with patches/ applied) and stage
# it as the Soleil session engine in build/engine.noindex.
#
# Usage: scripts/build_freerdp.sh [--clean]
#   FREERDP_SRC   FreeRDP checkout (default: ../FreeRDP next to Soleil)

source "$(dirname "$0")/common.sh"

if [ "${1:-}" = "--clean" ]; then
  log "清理旧的 FreeRDP 构建目录"
  archive_build_output "$FREERDP_BUILD"
  archive_build_output "$FREERDP_INSTALL"
fi

FREERDP_SRC="${FREERDP_SRC:-$ROOT/../FreeRDP}"
[ -e "$FREERDP_SRC/.git" ] || die "找不到 FreeRDP 源码：$FREERDP_SRC"
FREERDP_SRC="$(cd "$FREERDP_SRC" && pwd)"

branch="$(git -C "$FREERDP_SRC" rev-parse --abbrev-ref HEAD)"
# The engine reports this in /version; package checks compare it with the helper's Info.plist.
source_commit="$(git -C "$FREERDP_SRC" rev-parse --short=12 HEAD)"
if [ -n "$(git -C "$FREERDP_SRC" status --porcelain)" ]; then
  source_commit="${source_commit}-dirty"
fi
log "FreeRDP 源码：${FREERDP_SRC}（${branch}，$(git -C "$FREERDP_SRC" describe --tags --always)）"

require_tool cmake cmake
require_tool ninja ninja
require_tool pkg-config pkgconf

DEPS_PREFIX="$("$SCRIPTS/build_deps.sh")"
export MACOSX_DEPLOYMENT_TARGET="$TARGET_MACOS"
export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
use_private_dependencies "$DEPS_PREFIX"

engine_deps_stamp="$FREERDP_BUILD/soleil-deps-prefix"
if [ -d "$FREERDP_BUILD" ] && [ "$(cat "$engine_deps_stamp" 2>/dev/null || true)" != "$DEPS_PREFIX" ]; then
  archive_build_output "$FREERDP_BUILD"
fi
with_uri=OFF
case "${SOLEIL_DEPS_PROFILE:-release}" in with-uri|with-shaping) with_uri=ON ;; esac

# Mirrors the Homebrew freerdp formula (the smoothness baseline), minus the
# parts Soleil does not need.
CMAKE_ARGS=(
  -G Ninja
  -DCMAKE_BUILD_TYPE=Release
  "${PRIVATE_CMAKE_ARGS[@]}"
  -DCMAKE_INSTALL_PREFIX="$FREERDP_INSTALL"
  -DSOLEIL_SOURCE_COMMIT="$source_commit"
  -DOPENSSL_ROOT_DIR="$DEPS_PREFIX"
  -DWITH_URIPARSER="$with_uri"
  -DBUILD_SHARED_LIBS=ON
  -DBUILD_TESTING=OFF
  -DWITH_CLIENT_SDL=ON
  -DWITH_CLIENT_SDL3=ON
  -DWITH_CLIENT_SDL2=OFF
  -DWITH_APPLE_VIDEOTOOLBOX=ON
  -DWITH_JPEG=ON
  -DWINPR_UTILS_IMAGE_APPLE=ON
  -DWITH_MANPAGES=OFF
  -DWITH_WEBVIEW=OFF
  -DWITH_X11=OFF
  -DWITH_CLIENT_MAC=OFF
  -DWITH_SERVER=OFF
  -DWITH_PROXY=OFF
  -DWITH_SHADOW=OFF
  -DWITH_SAMPLE=OFF
  -DWITH_FFMPEG=OFF
  -DWITH_SWSCALE=OFF
  -DCHANNEL_URBDRC=OFF
  -DCHANNEL_RDPEWA=OFF
  # Camera redirection with the AVFoundation backend only; the movie and
  # GStreamer backends would pull more Homebrew libraries into the bundle.
  -DCHANNEL_RDPECAM_CLIENT=ON
  -DWITH_RDPECAM_MOVIE=OFF
  -DWITH_RDPECAM_GSTREAMER=OFF
  # Opt-in only: the bundled app and its vendored default suppress the wire capability unless enabled.
  -DWITH_RDPEUDP=ON
  -DWITH_ABSOLUTE_PLUGIN_LOAD_PATHS=OFF
  -DWITH_JANSSON_REQUIRED=ON
)

if [ "$with_uri" = OFF ]; then
  # WinPR's regex probe inherits a -lrt check flag; macOS exports the POSIX
  # regex functions from libSystem. Keep URL validation enabled without uriparser.
  CMAKE_ARGS+=(-DWINPR_HAVE_REGCOMP=ON)
fi

log "配置 FreeRDP"
cmake -S "$FREERDP_SRC" -B "$FREERDP_BUILD" "${CMAKE_ARGS[@]}"
printf '%s\n' "$DEPS_PREFIX" > "$engine_deps_stamp"

log "编译 FreeRDP"
nice cmake --build "$FREERDP_BUILD" --parallel "$BUILD_JOBS"

log "安装到 $FREERDP_INSTALL"
archive_build_output "$FREERDP_INSTALL"
cmake --install "$FREERDP_BUILD" >/dev/null
printf '%s\n' "$source_commit" > "$FREERDP_INSTALL/.soleil-source-commit"

"$SCRIPTS/stage_engine.sh"
