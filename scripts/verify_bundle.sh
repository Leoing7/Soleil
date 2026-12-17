#!/bin/bash
# Self-contained bundle checks a–j.
#
# Usage:
#   scripts/verify_bundle.sh <dir>     # dir containing Helpers/ and Frameworks/
#                                      # (build/engine.noindex or Soleil.app/Contents)
#   scripts/verify_bundle.sh <X.app>   # a full app bundle, adds codesign --deep check
#   scripts/verify_bundle.sh <ZIP>     # extract Soleil.zip under build/checks.noindex

source "$(dirname "$0")/common.sh"

TARGET="${1:?用法：verify_bundle.sh <目录、.app 或 .zip>}"
if [[ "$TARGET" == *.zip ]]; then
  [ -f "$TARGET" ] || die "未找到 ZIP：$TARGET"
  mkdir -p "$CHECKS"
  unpacked="$(mktemp -d "$CHECKS/verify.XXXXXXXX")"
  trap 'archive_build_output "$unpacked"' EXIT
  ditto -x -k "$(realpath "$TARGET")" "$unpacked"
  TARGET="$unpacked/Soleil.app"
fi
TARGET="$(cd "$TARGET" && pwd)"
APP=""
if [[ "$TARGET" == *.app ]]; then
  APP="$TARGET"
  CONTENTS="$TARGET/Contents"
else
  CONTENTS="$TARGET"
fi

HELPER="$CONTENTS/Helpers/$HELPER_APP_NAME"
HELPER_BIN="$HELPER/Contents/MacOS/$HELPER_EXEC_NAME"
FW="$CONTENTS/Frameworks"
[ -x "$HELPER_BIN" ] || die "未找到内嵌引擎：$HELPER_BIN"

FAILED=0
fail() { printf '\033[1;31m  ✗\033[0m %s\n' "$*"; FAILED=$((FAILED + 1)); }

MACHOS=()
while IFS= read -r -d '' f; do
  is_macho "$f" && MACHOS+=("$f")
done < <(find "$CONTENTS" -type f -print0)
log "校验 ${CONTENTS/#$HOME/~}（${#MACHOS[@]} 个 Mach-O）"

FORBIDDEN="/opt/homebrew/|/usr/local/"

# a. otool -L: no absolute non-system dependencies; every @rpath dep present.
bad=0
for f in "${MACHOS[@]}"; do
  while read -r dep; do
    if [[ "$dep" =~ ^($FORBIDDEN) || "$dep" == "$BUILD/"* ]]; then
      fail "a. ${f#$CONTENTS/} 依赖绝对路径 $dep"; bad=1
    fi
    case "$dep" in
      /usr/lib/*|/System/*) ;;
      @rpath/*)
        [ -e "$FW/${dep#@rpath/}" ] || { fail "a. ${f#$CONTENTS/} 依赖 ${dep}，但 Frameworks 里没有"; bad=1; } ;;
      @*) ;;
      *) fail "a. ${f#$CONTENTS/} 依赖未内嵌的库 $dep"; bad=1 ;;
    esac
  done < <(dylib_deps "$f")
done
[ $bad -eq 0 ] && ok "a. otool -L：零 /opt/homebrew、零 /usr/local、零构建目录，@rpath 依赖齐全"

# b. LC_RPATH: relative only. Exception: /usr/lib/swift, which Xcode adds to
# Swift executables for the OS-provided Swift runtime (a system path).
bad=0; system_rpaths=0
for f in "${MACHOS[@]}"; do
  while read -r rp; do
    [ -n "$rp" ] || continue
    case "$rp" in
      @*) ;;
      /usr/lib/swift) system_rpaths=$((system_rpaths + 1)) ;;
      *) fail "b. ${f#$CONTENTS/} 含绝对 LC_RPATH $rp"; bad=1 ;;
    esac
  done < <(rpaths_of "$f")
done
if [ $bad -eq 0 ]; then
  if [ $system_rpaths -gt 0 ]; then
    ok "b. LC_RPATH 全部为 @loader_path / @executable_path（另有 $system_rpaths 条系统 Swift 运行时 /usr/lib/swift）"
  else
    ok "b. LC_RPATH 全部为 @loader_path / @executable_path"
  fi
fi

# c. strings: no absolute library paths FreeRDP could dlopen.
bad=0; notes=0
STRINGS_TARGETS=("$HELPER_BIN")
for f in "$FW"/libfreerdp*.dylib "$FW"/libwinpr*.dylib; do [ -e "$f" ] && STRINGS_TARGETS+=("$f"); done
for f in "${STRINGS_TARGETS[@]}"; do
  hits="$(strings -a "$f" | grep -F -e /opt/homebrew -e /usr/local/ -e "$BUILD" || true)"
  [ -n "$hits" ] || continue
  libhits="$(echo "$hits" | grep -E '\.(dylib|so)([^a-zA-Z]|$)|/lib/freerdp|/lib/winpr' || true)"
  if [ -n "$libhits" ]; then
    fail "c. ${f#$CONTENTS/} 内嵌库路径字符串："; echo "$libhits" | head -5 | sed 's/^/       /'; bad=1
  else
    notes=$((notes + $(echo "$hits" | wc -l)))
  fi
done
if [ $bad -eq 0 ]; then
  if [ $notes -gt 0 ]; then
    ok "c. strings：无可被加载的绝对库路径（另有 $notes 条 WinPR 安装前缀字符串，如 etc/、share/WinPR，只作配置目录兜底，不影响加载）"
  else
    ok "c. strings：无绝对路径字符串"
  fi
fi

# d. minos <= TARGET_MACOS.
bad=0; max_minos="0"
for f in "${MACHOS[@]}"; do
  m="$(minos_of "$f")"
  [ -n "$m" ] || { fail "d. ${f#$CONTENTS/} 没有 minos 信息"; bad=1; continue; }
  version_le "$max_minos" "$m" && max_minos="$m"
  version_le "$m" "$TARGET_MACOS" || { fail "d. ${f#$CONTENTS/} minos $m 高于目标系统 $TARGET_MACOS"; bad=1; }
done
[ $bad -eq 0 ] && ok "d. 全部 minos ≤ ${TARGET_MACOS}（实际最低系统版本：macOS ${max_minos}）"

# e. arm64 everywhere.
bad=0
for f in "${MACHOS[@]}"; do
  lipo -archs "$f" | tr ' ' '\n' | grep -qx arm64 || { fail "e. ${f#$CONTENTS/} 不含 arm64（$(lipo -archs "$f")）"; bad=1; }
done
[ $bad -eq 0 ] && ok "e. 全部 Mach-O 含 arm64"

# f. buildconfig and usage descriptions for macOS permissions.
bad=0
cfg="$("$HELPER_BIN" /buildconfig 2>&1 || true)"
if ! echo "$cfg" | grep -q 'WITH_APPLE_VIDEOTOOLBOX=ON' || ! echo "$cfg" | grep -q 'WITH_CLIENT_SDL3=ON'; then
  fail "f. /buildconfig 缺少 WITH_APPLE_VIDEOTOOLBOX=ON 或 WITH_CLIENT_SDL3=ON"; bad=1
fi
PLISTS=("$HELPER/Contents/Info.plist")
[ -n "$APP" ] && PLISTS+=("$CONTENTS/Info.plist")
for plist in "${PLISTS[@]}"; do
  for key in NSMicrophoneUsageDescription NSCameraUsageDescription NSLocalNetworkUsageDescription; do
    value="$(/usr/libexec/PlistBuddy -c "Print :$key" "$plist" 2>/dev/null || true)"
    [ -n "$value" ] || { fail "f. ${plist#$CONTENTS/} 缺少 ${key}"; bad=1; }
  done
done
[ $bad -eq 0 ] && ok "f. /buildconfig：WITH_APPLE_VIDEOTOOLBOX=ON、WITH_CLIENT_SDL3=ON；${#PLISTS[@]} 个 Info.plist 含麦克风、摄像头与本地网络说明"

# g. code signatures.
if [ -n "$APP" ]; then
  proxy="$CONTENTS/Helpers/SoleilDockProxy"
  [ -x "$proxy" ] && codesign --verify --strict "$proxy" || fail "g. Dock 代理可执行文件缺失或签名无效"
  bridge="$CONTENTS/Helpers/soleil-mcp"
  [ -x "$bridge" ] && codesign --verify --strict "$bridge" || fail "g. MCP 桥接程序 soleil-mcp 缺失或签名无效"
  agent="$CONTENTS/Helpers/SoleilAgent.app"
  [ -x "$agent/Contents/MacOS/SoleilAgent" ] && codesign --verify --strict "$agent" || fail "g. Mac 小助手 SoleilAgent.app 缺失或签名无效"
  if out="$(codesign --verify --deep --strict "$APP" 2>&1)"; then
    ok "g. codesign --verify --deep --strict ${APP##*/}"
  else
    fail "g. codesign 校验失败：$out"
  fi
else
  bad=0
  for f in "$FW"/*.dylib "$HELPER"; do
    codesign --verify --strict "$f" >/dev/null 2>&1 || { fail "g. 签名无效：${f#$CONTENTS/}"; bad=1; }
  done
  [ $bad -eq 0 ] && ok "g. codesign --verify --strict：全部 dylib 与 $HELPER_APP_NAME"
fi

# h. Runtime smoke test: nothing loaded from Homebrew or /usr/local. WinPR needs HOME, the
#    rest of the environment (PATH, DYLD_*, Homebrew vars) is cleared.
smoke="$(env -i HOME="$HOME" DYLD_PRINT_LIBRARIES=1 "$HELPER_BIN" /version 2>&1 || true)"
external_loads="$(echo "$smoke" | grep -Ec '/opt/homebrew|/usr/local' || true)"
if echo "$smoke" | grep -q 'FreeRDP version' && [ "$external_loads" = "0" ]; then
  ok "h. DYLD_PRINT_LIBRARIES 冒烟测试：加载自 /opt/homebrew 或 /usr/local 的库 = 0"
else
  fail "h. 冒烟测试失败（/opt/homebrew 或 /usr/local 加载 ${external_loads} 次）"
  echo "$smoke" | grep -E '/opt/homebrew|/usr/local|Library not loaded|error' | head -5 | sed 's/^/       /'
fi

# i. Audit all Mach-O loading paths, the public framework allowlist and weak imports.
macho_load_paths() {
  otool -arch all -l "$1" | awk '
    $1 == "cmd" {
      cmd = $2
      next
    }
    cmd ~ /^LC_.*(DYLIB|DYLINKER|SUB_FRAMEWORK|SUB_UMBRELLA|SUB_LIBRARY)$/ || cmd == "LC_RPATH" {
      if ($1 == "name" || $1 == "path" || $1 == "umbrella" || $1 == "sub_library") {
        sub(/^[[:space:]]*[^[:space:]]+[[:space:]]+/, "")
        sub(/[[:space:]]+\(offset [0-9]+\)[[:space:]]*$/, "")
        print cmd "\t" $0
      }
    }'
}

bad=0
allowlist="$SCRIPTS/macos15-frameworks.txt"
[ -s "$allowlist" ] || die "i. 找不到 macOS 15 系统框架允许清单"
for f in "${MACHOS[@]}"; do
  relative="${f#"$CONTENTS"/}"
  if ! load_paths="$(macho_load_paths "$f")"; then
    fail "i. 无法读取 $relative 的 Mach-O 加载路径"
    bad=1
    continue
  fi
  while IFS=$'\t' read -r command path; do
    case "$path/" in
      */opt/homebrew/*|*/usr/local/*)
        fail "i. $relative 的 $command 引用 $path"; bad=1 ;;
    esac
    case "$path" in
      /System/*/*.framework/*)
        framework="${path#"/System/Library/Frameworks/"}"
        framework="${framework%%.framework/*}"
        if ! grep -Fxq -- "$framework" "$allowlist"; then
          fail "i. $relative 链接清单外系统框架 $path"; bad=1
        fi
        [ "$command" != LC_LOAD_WEAK_DYLIB ] || printf '    弱链接框架 %s → %s\n' "$relative" "$path"
        ;;
      *)
        [ "$command" != LC_LOAD_WEAK_DYLIB ] || printf '    弱链接库 %s → %s\n' "$relative" "$path"
        ;;
    esac
  done <<< "$load_paths"
  if ! imports="$(nm -arch all -m -u "$f")"; then
    fail "i. 无法读取 $relative 的符号导入"; bad=1
    continue
  fi
  awk -v file="$relative" '/^[[:space:]]*[(]undefined[)][[:space:]]+weak[[:space:]]/ {
    sub(/^[[:space:]]*\(undefined\)[[:space:]]+/, "")
    print "    弱链接符号 " file " → " $0
  }' <<< "$imports"
done
[ $bad -eq 0 ] && ok "i. Mach-O 加载路径与 macOS 15 系统框架允许清单校验通过"

# j. Build identity: the helper's FreeRDPCommit is what the engine binary itself reports, and a
#    full app records SoleilCommit. A new app paired with a stale engine fails here.
binary_commit="$(env -i HOME="$HOME" "$HELPER_BIN" /version 2>/dev/null \
  | sed -nE 's/^This is FreeRDP version .*\(([[:xdigit:]]{7,40}(-dirty)?)\)$/\1/p' || true)"
plist_commit="$(/usr/libexec/PlistBuddy -c 'Print :FreeRDPCommit' "$HELPER/Contents/Info.plist" 2>/dev/null || true)"
bad=0
if [ -z "$binary_commit" ]; then
  fail "j. 引擎没有报告提交号（需用 scripts/build_freerdp.sh 重新编译）"; bad=1
elif [ "$plist_commit" != "$binary_commit" ]; then
  fail "j. 引擎 Info.plist 记录 FreeRDPCommit=${plist_commit:-空}，二进制报告 ${binary_commit}"; bad=1
fi
app_commit=""
if [ -n "$APP" ]; then
  app_commit="$(/usr/libexec/PlistBuddy -c 'Print :SoleilCommit' "$CONTENTS/Info.plist" 2>/dev/null || true)"
  [[ "$app_commit" =~ ^[[:xdigit:]]{7,40}(-dirty)?$ ]] || { fail "j. 主应用 SoleilCommit 无效：${app_commit:-空}"; bad=1; }
fi
[ $bad -eq 0 ] && ok "j. 构建身份：引擎 ${binary_commit}${app_commit:+，主应用 ${app_commit}}"

# Summary.
dylibs="$(ls "$FW" 2>/dev/null | grep -c '\.dylib$' || true)"
size="$(du -sh "${APP:-$CONTENTS}" | awk '{print $1}')"
log "内嵌 dylib $dylibs 个，大小 ${size}，实际最低系统版本 macOS $max_minos"
if [ $FAILED -gt 0 ]; then
  die "$FAILED 项校验未通过"
fi
ok "全部校验通过"
