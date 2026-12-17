#!/bin/bash
# Stage the compiled SDL3 client as Helpers/SoleilSession.app plus every
# non-system dylib it needs in Frameworks/, rewrite all install names to
# @rpath, sign everything ad-hoc and verify the result.
#
# Output: build/engine.noindex/{Helpers,Frameworks}, embedded into Soleil.app/Contents
# by scripts/embed_engine.sh (Xcode build phase).

source "$(dirname "$0")/common.sh"

DEPS_PREFIX="$("$SCRIPTS/build_deps.sh" --prefix)"
[ -f "$DEPS_PREFIX/.complete" ] || die "缺少私有依赖前缀：$DEPS_PREFIX"
DEPS_PREFIX="$(cd "$DEPS_PREFIX" && pwd -P)"

[ -d "$FREERDP_INSTALL/bin" ] || die "未找到 FreeRDP 安装目录 ${FREERDP_INSTALL}，请先运行 scripts/build_freerdp.sh"

SRC_BIN=""
for name in sdl3-freerdp sdl-freerdp; do
  if [ -x "$FREERDP_INSTALL/bin/$name" ]; then SRC_BIN="$FREERDP_INSTALL/bin/$name"; break; fi
done
[ -n "$SRC_BIN" ] || die "未在 $FREERDP_INSTALL/bin 找到 SDL3 客户端"
SRC_BIN="$(realpath "$SRC_BIN")"
SRC_BIN_DIR="$(dirname "$SRC_BIN")"
# FreeRDP's install tree contains only its own rpath; expose the private
# dependencies for this metadata query before rewriting the bundle rpaths.
version_output="$(env -i HOME="$HOME" DYLD_LIBRARY_PATH="$DEPS_PREFIX/lib" "$SRC_BIN" /version)" \
  || die "无法读取 FreeRDP 版本：$SRC_BIN"
VERSION="$(sed -nE 's/^This is FreeRDP version ([0-9]+\.[0-9]+\.[0-9]+).*/\1/p' <<< "$version_output")"
# build_freerdp.sh builds the commit into the binary; the helper records what the binary reports.
COMMIT="$(sed -nE 's/^This is FreeRDP version .*\(([[:xdigit:]]{7,40}(-dirty)?)\)$/\1/p' <<< "$version_output")"
[ -n "$COMMIT" ] || die "引擎没有报告提交号，请用 scripts/build_freerdp.sh 重新编译：$version_output"
[ -n "$VERSION" ] || die "无法解析 FreeRDP 版本：$version_output"
log "暂存引擎 ${SRC_BIN}（FreeRDP ${VERSION}）"

archive_build_output "$BUILD/engine"
archive_build_output "$ENGINE_STAGE"
HELPER="$ENGINE_STAGE/Helpers/$HELPER_APP_NAME"
HELPER_BIN="$HELPER/Contents/MacOS/$HELPER_EXEC_NAME"
FW="$ENGINE_STAGE/Frameworks"
mkdir -p "$HELPER/Contents/MacOS" "$FW"

write_helper_metadata "$HELPER" "$VERSION" "$COMMIT"
cp "$SRC_BIN" "$HELPER_BIN"
chmod 755 "$HELPER_BIN"

# ---------------------------------------------------------------------------
# 1. Collect the dependency closure (resolving @rpath / @loader_path).
# ---------------------------------------------------------------------------
work="$(mktemp -d "$BUILD/.stage-engine.XXXXXXXX")"
trap 'archive_build_output "$work"' EXIT
QUEUE="$work/queue"; SEEN="$work/seen"
touch "$QUEUE" "$SEEN"

# resolve_dep <install name> <referencing file (original location)>
resolve_dep() {
  local dep="$1" ref="$2" refdir name rp cand
  refdir="$(dirname "$ref")"
  case "$dep" in
    @rpath/*)
      name="${dep#@rpath/}"
      while read -r rp; do
        [ -n "$rp" ] || continue
        rp="${rp//@loader_path/$refdir}"
        rp="${rp//@executable_path/$SRC_BIN_DIR}"
        if [ -e "$rp/$name" ]; then realpath "$rp/$name"; return 0; fi
      done < <(rpaths_of "$ref")
      for cand in "$FREERDP_INSTALL/lib" "$DEPS_PREFIX/lib"; do
        if [ -e "$cand/$name" ]; then realpath "$cand/$name"; return 0; fi
      done
      die "无法解析 ${dep}（被 ${ref} 引用）" ;;
    @loader_path/*) realpath "$refdir/${dep#@loader_path/}" ;;
    @executable_path/*) realpath "$SRC_BIN_DIR/${dep#@executable_path/}" ;;
    /*) [ -e "$dep" ] || die "依赖不存在：${dep}（被 ${ref} 引用）"; realpath "$dep" ;;
    *) die "无法识别的依赖 ${dep}（被 ${ref} 引用）" ;;
  esac
}

enqueue_deps() {
  local file="$1" dep resolved
  while read -r dep; do
    case "$dep" in /usr/lib/*|/System/*) continue ;; esac
    resolved="$(resolve_dep "$dep" "$file")" || die "无法解析 ${dep}（被 $file 引用）"
    case "$resolved" in
      "$FREERDP_INSTALL"/lib/*|"$DEPS_PREFIX"/lib/*) ;;
      *) die "依赖位于 FreeRDP 安装和私有前缀之外：${resolved}（被 $file 引用）" ;;
    esac
    grep -qxF "$resolved" "$SEEN" || { echo "$resolved" >> "$SEEN"; echo "$resolved" >> "$QUEUE"; }
  done < <(dylib_deps "$file")
}

enqueue_deps "$SRC_BIN"
while [ -s "$QUEUE" ]; do
  lib="$(head -1 "$QUEUE")"
  sed -i '' '1d' "$QUEUE"
  id="$(dylib_id "$lib")"
  name="$(basename "${id:-$lib}")"
  if [ -e "$FW/$name" ]; then
    cmp -s "$lib" "$FW/$name" || die "两个不同的库同名：$name"
    continue
  fi
  cp "$lib" "$FW/$name"
  chmod 644 "$FW/$name"
  enqueue_deps "$lib"
done
log "收集到 $(ls "$FW" | wc -l | tr -d ' ') 个依赖库"

# ---------------------------------------------------------------------------
# 2. Rewrite install names and rpaths.
# ---------------------------------------------------------------------------
edit_macho() {
  local output
  if ! output="$(install_name_tool "$@" 2>&1)"; then
    die "$output"
  fi
}

fix_macho() {
  local file="$1" new_rpath="$2" args=() dep rp
  if [ -n "$(dylib_id "$file")" ]; then
    args+=(-id "@rpath/$(basename "$file")")
  fi
  while read -r dep; do
    case "$dep" in
      /usr/lib/*|/System/*) ;;
      *) args+=(-change "$dep" "@rpath/$(basename "$dep")") ;;
    esac
  done < <(dylib_deps "$file")
  if [ ${#args[@]} -gt 0 ]; then
    edit_macho "${args[@]}" "$file"
  fi
  while read -r rp; do
    [ -n "$rp" ] || continue
    edit_macho -delete_rpath "$rp" "$file"
  done < <(rpaths_of "$file")
  edit_macho -add_rpath "$new_rpath" "$file"
}

for lib in "$FW"/*.dylib; do
  fix_macho "$lib" "@loader_path"
done
fix_macho "$HELPER_BIN" "$HELPER_RPATH"
ok "install name 与 rpath 已改写为 @rpath"

# ---------------------------------------------------------------------------
# 3. Ad-hoc sign bottom-up: dylibs, then the helper bundle.
# ---------------------------------------------------------------------------
for lib in "$FW"/*.dylib; do
  codesign --force --sign - --timestamp=none "$lib" >/dev/null 2>&1 || die "签名失败：$lib"
done
sign_helper "$HELPER"
ok "已 Ad-Hoc 签名（$(ls "$FW" | wc -l | tr -d ' ') 个 dylib + ${HELPER_APP_NAME}）"

# ---------------------------------------------------------------------------
# 4. Verify.
# ---------------------------------------------------------------------------
"$SCRIPTS/verify_bundle.sh" "$ENGINE_STAGE"
printf '%s\n' "$("$SCRIPTS/build_deps.sh" --prefix)" > "$ENGINE_STAGE/.deps-prefix"
