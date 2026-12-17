#!/bin/bash
# Build the locked upstream libraries for the bundled arm64 session engine.
# With --prefix, print the expected install location without configuring anything.

source "$(dirname "$0")/common.sh"

deps_profile="${SOLEIL_DEPS_PROFILE:-release}"
case "$deps_profile" in
  release) profile_suffix="" ;;
  with-uri|with-shaping) profile_suffix="-$deps_profile" ;;
  *) die "未知依赖构建配置：$deps_profile" ;;
esac

cache_root="${SOLEIL_DEPS_CACHE:-$HOME/Library/Caches/Soleil}"
[[ "$cache_root" = /* ]] || die "SOLEIL_DEPS_CACHE 必须是绝对路径"
lock="$SCRIPTS/deps.lock"
lock_hash="$(shasum -a 256 "$lock" | cut -d' ' -f1)"
prefix="$cache_root/deps-macos15-${lock_hash}${profile_suffix}"

if [ "${1:-}" = "--prefix" ]; then
  printf '%s\n' "$prefix"
  exit 0
fi
[ $# -eq 0 ] || die "用法：build_deps.sh [--prefix]"

# Keep stdout available for the prefix, including when called by another script.
if [ "${SOLEIL_DEPS_LOCK_HELD:-}" != "$prefix" ]; then
  printf '%s\n' "$prefix"
fi
exec 1>&2
marker="$prefix/.complete"
if cmp -s "$lock" "$marker"; then
  log "复用 macOS 15 依赖缓存：$prefix"
  exit 0
fi

require_tool cmake cmake
require_tool ninja ninja
require_tool pkg-config pkgconf
mkdir -p "$cache_root/sources"

# flock releases the lock even on interruption. The building child checks the
# completion marker again after acquiring it.
if [ "${SOLEIL_DEPS_LOCK_HELD:-}" != "$prefix" ]; then
  exec /usr/bin/python3 - "$prefix" "$0" <<'PY'
import fcntl
import os
import subprocess
import sys

prefix, script = sys.argv[1:]
with open(prefix + ".lock", "a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    env = dict(os.environ, SOLEIL_DEPS_LOCK_HELD=prefix)
    sys.exit(subprocess.call(["/bin/bash", script], env=env, pass_fds=(lock.fileno(),)))
PY
fi
if cmp -s "$lock" "$marker"; then
  log "复用 macOS 15 依赖缓存：$prefix"
  exit 0
fi

export MACOSX_DEPLOYMENT_TARGET="$TARGET_MACOS"
export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
export CC="$(xcrun --sdk macosx --find clang)"
export CXX="$(xcrun --sdk macosx --find clang++)"
use_private_dependencies "$prefix"

work="$(mktemp -d "$cache_root/.deps-work.XXXXXXXX")"
trap 'archive_build_output "$work" "$cache_root"' EXIT
if [ -e "$prefix" ]; then
  archive_build_output "$prefix" "$cache_root"
fi

# Configure each project out of tree. Use a final install prefix throughout
# because upstream CMake and pkg-config files can embed it.
cmake_build() {
  local name="$1" src="$2"
  shift 2
  cmake -S "$src" -B "$work/build-$name" -G Ninja \
    "${PRIVATE_CMAKE_ARGS[@]}" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$prefix" \
    -DCMAKE_INSTALL_LIBDIR=lib \
    -DCMAKE_INSTALL_RPATH="@loader_path;$prefix/lib" \
    -DCMAKE_C_FLAGS="-mmacosx-version-min=$TARGET_MACOS" \
    -DCMAKE_CXX_FLAGS="-mmacosx-version-min=$TARGET_MACOS" \
    -DCMAKE_OBJC_FLAGS="-mmacosx-version-min=$TARGET_MACOS" \
    -DBUILD_SHARED_LIBS=ON "$@"
  nice cmake --build "$work/build-$name" --parallel "$BUILD_JOBS"
  cmake --install "$work/build-$name"
}

verified_archive() {
  local archive="$1" expected="$2"
  [ -f "$archive" ] && [ "$(shasum -a 256 "$archive" | cut -d' ' -f1)" = "$expected" ]
}

while read -r name version sha url; do
  case "$name" in ''|\#*) continue ;; esac
  case "$name:$deps_profile" in harfbuzz:release|harfbuzz:with-uri|uriparser:release) continue ;; esac
  log "编译 $name ${version}（arm64，macOS ${TARGET_MACOS}）"
  archive="$cache_root/sources/$sha-${url##*/}"
  if [ -n "${SOLEIL_DEPS_SOURCES:-}" ]; then
    archive="$SOLEIL_DEPS_SOURCES/${url##*/}"
    verified_archive "$archive" "$sha" || die "$archive 与锁文件的 SHA-256 不一致或文件缺失"
  elif ! verified_archive "$archive" "$sha"; then
    /usr/bin/curl --fail --silent --show-error --location --retry 2 \
      --proto '=https' --proto-redir '=https' --output "$work/archive" "$url"
    verified_archive "$work/archive" "$sha" || die "$url 的 SHA-256 与锁文件不一致"
    mv -f "$work/archive" "$archive"
  fi

  src="$work/$name"
  mkdir "$src"
  tar -xf "$archive" --strip-components 1 -C "$src"

  case "$name" in
    sdl)
      cmake_build "$name" "$src" -DSDL_SHARED=ON -DSDL_STATIC=OFF -DSDL_TEST_LIBRARY=OFF \
        -DSDL_TESTS=OFF -DSDL_EXAMPLES=OFF
      ;;
    freetype)
      cmake_build "$name" "$src" -DFT_DISABLE_PNG=ON -DFT_DISABLE_BROTLI=ON \
        -DFT_DISABLE_BZIP2=ON -DFT_DISABLE_HARFBUZZ=ON -DFT_DISABLE_HVF=ON
      ;;
    harfbuzz)
      cmake_build "$name" "$src" -DHB_HAVE_GLIB=OFF -DHB_HAVE_GRAPHITE2=OFF \
        -DHB_HAVE_ICU=OFF -DHB_HAVE_CORETEXT=OFF -DHB_HAVE_FREETYPE=ON -DHB_BUILD_SUBSET=OFF \
        -DHB_BUILD_RASTER=OFF -DHB_BUILD_VECTOR=OFF -DHB_BUILD_GPU=OFF
      ;;
    sdl_ttf)
      harfbuzz=OFF
      [ "$deps_profile" != with-shaping ] || harfbuzz=ON
      cmake_build "$name" "$src" -DSDLTTF_VENDORED=OFF -DSDLTTF_STRICT=ON \
        -DSDLTTF_HARFBUZZ="$harfbuzz" -DSDLTTF_PLUTOSVG=OFF -DSDLTTF_SAMPLES=OFF
      ;;
    openssl)
      # no-module builds the legacy provider into libcrypto for WinPR (NLA/NTLM)
      # and removes the runtime dependency on an external provider module.
      (
        cd "$src"
        /usr/bin/perl ./Configure darwin64-arm64-cc shared no-module \
          no-apps no-docs no-tests --prefix="$prefix" --libdir=lib --openssldir=/etc/ssl \
          "-isysroot" "$SDKROOT" "-mmacosx-version-min=$TARGET_MACOS" -Wl,-headerpad_max_install_names
        nice /usr/bin/make -j "$BUILD_JOBS" build_sw
        /usr/bin/make install_sw
      )
      ;;
    jansson)
      cmake_build "$name" "$src" -DJANSSON_BUILD_SHARED_LIBS=ON -DJANSSON_WITHOUT_TESTS=ON \
        -DJANSSON_BUILD_DOCS=OFF -DJANSSON_EXAMPLES=OFF
      ;;
    uriparser)
      cmake_build "$name" "$src" -DURIPARSER_BUILD_TESTS=OFF -DURIPARSER_BUILD_DOCS=OFF \
        -DURIPARSER_BUILD_TOOLS=OFF
      ;;
    *) die "锁文件包含未知库：$name" ;;
  esac
done < "$lock"

for lib in "$prefix/lib/"*.dylib; do
  [ ! -L "$lib" ] || continue
  [ "$(lipo -archs "$lib")" = arm64 ] || die "$lib 的目标架构不是 arm64"
  minos="$(minos_of "$lib")"
  [ -n "$minos" ] && version_le "$minos" "$TARGET_MACOS" || die "$lib 的最低系统版本无效：$minos"
done

cp "$lock" "$work/.complete"
mv "$work/.complete" "$marker"
ok "macOS 15 依赖已安装：$prefix"
