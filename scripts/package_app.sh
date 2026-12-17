#!/bin/bash
# Full release pipeline (design §5.4):
#   engine (if not staged) → xcodegen → swift test → xcodebuild Release
#   → build/export.noindex/Soleil.app → self-contained checks a–j → Soleil.zip
#
# Usage: scripts/package_app.sh [--rebuild-engine] [--skip-tests]

source "$(dirname "$0")/common.sh"

REBUILD_ENGINE=0
SKIP_TESTS=0
for arg in "$@"; do
  case "$arg" in
    --rebuild-engine) REBUILD_ENGINE=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    *) die "未知参数：$arg" ;;
  esac
done

require_tool xcodebuild
mkdir -p "$BUILD"
archive_build_output "$BUILD/DerivedData"
archive_build_output "$BUILD/export/Soleil.app"
archive_build_output "$BUILD/engine"

# 1. Engine
STAGED_BIN="$ENGINE_STAGE/Helpers/$HELPER_APP_NAME/Contents/MacOS/$HELPER_EXEC_NAME"
expected_deps="$("$SCRIPTS/build_deps.sh" --prefix)"
staged_deps="$(cat "$ENGINE_STAGE/.deps-prefix" 2>/dev/null || true)"
if [ $REBUILD_ENGINE -eq 1 ] || [ ! -x "$STAGED_BIN" ] || [ "$staged_deps" != "$expected_deps" ]; then
  log "1/7 编译并暂存 FreeRDP 引擎"
  "$SCRIPTS/build_freerdp.sh"
else
  log "1/7 复用已暂存的引擎（--rebuild-engine 可强制重编）"
  # The staged helper keeps the Info.plist it was staged with. Bring it up to
  # date with Helper/ (usage descriptions, icon) and re-sign it if that changed.
  STAGED_HELPER="$ENGINE_STAGE/Helpers/$HELPER_APP_NAME"
  helper_version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' \
    "$STAGED_HELPER/Contents/Info.plist" 2>/dev/null || echo 3.33.1)"
  # The commit comes from the staged binary itself, never from its old Info.plist.
  helper_commit="$(engine_git_commit "$STAGED_BIN")"
  [ -n "$helper_commit" ] || die "已暂存的引擎没有报告提交号，请加 --rebuild-engine"
  fresh_helper="$(mktemp -d "$BUILD/.helper-metadata.XXXXXXXX")"
  write_helper_metadata "$fresh_helper" "$helper_version" "$helper_commit"
  if ! diff -rq "$fresh_helper/Contents/Resources" "$STAGED_HELPER/Contents/Resources" >/dev/null 2>&1 \
      || ! cmp -s "$fresh_helper/Contents/Info.plist" "$STAGED_HELPER/Contents/Info.plist" \
      || ! cmp -s "$fresh_helper/Contents/PkgInfo" "$STAGED_HELPER/Contents/PkgInfo"; then
    write_helper_metadata "$STAGED_HELPER" "$helper_version" "$helper_commit"
    sign_helper "$STAGED_HELPER"
    ok "已按 Helper/ 更新暂存引擎的 Info.plist 并重新签名"
  fi
  archive_build_output "$fresh_helper"
  "$SCRIPTS/verify_bundle.sh" "$ENGINE_STAGE" >/dev/null || die "已暂存的引擎未通过校验，请加 --rebuild-engine"
  ok "引擎校验通过"
fi

# 2. Project
log "2/7 生成 Xcode 工程"
"$SCRIPTS/generate_xcodeproj.sh"

# 3. Unit tests
if [ $SKIP_TESTS -eq 0 ]; then
  log "3/7 swift test（SoleilCore）"
  if ! (cd "$ROOT/Packages/SoleilCore" && nice swift test --jobs "$BUILD_JOBS" >"$BUILD/swift_test.log" 2>&1); then
    grep -E "error:|failed" "$BUILD/swift_test.log" | head -20 >&2 || true
    die "swift test 失败，详见 build/swift_test.log"
  fi
  ok "swift test：$(grep -E 'Executed [0-9]+ tests' "$BUILD/swift_test.log" | tail -1 | sed 's/^[[:space:]]*//')"
else
  warn "3/7 已跳过 swift test"
fi

# 4. App build
# The engine is copied in by a script phase, and Xcode does not re-sign the app
# when only that copy changed, which leaves the outer signature broken (check g).
# Start from a clean DerivedData whenever the staged engine differs from the last build.
ENGINE_STAMP="$DERIVED_DATA/soleil-engine.sha256"
engine_hash=$(cd "$ENGINE_STAGE" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 \
  | shasum -a 256 | cut -d' ' -f1)
if [ -d "$DERIVED_DATA" ] && [ "$(cat "$ENGINE_STAMP" 2>/dev/null || true)" != "$engine_hash" ]; then
  warn "内置引擎与上次构建不同，归档 ${DERIVED_DATA##*/} 后完整构建"
  archive_build_output "$DERIVED_DATA"
fi
log "4/7 xcodebuild Release（日志：build/xcodebuild.log）"
app_commit="$(git -C "$ROOT" rev-parse --short=12 HEAD)" || die "无法读取 Soleil 提交号"
if [ -n "$(git -C "$ROOT" status --porcelain)" ]; then
  app_commit="${app_commit}-dirty"
fi
if ! nice xcodebuild \
    -project "$ROOT/Soleil.xcodeproj" \
    -scheme Soleil \
    -configuration Release \
    -jobs "$BUILD_JOBS" \
    -derivedDataPath "$DERIVED_DATA" \
    -destination 'platform=macOS,arch=arm64' \
    "SOLEIL_APP_COMMIT=$app_commit" \
    build >"$BUILD/xcodebuild.log" 2>&1; then
  grep -E 'error:|\*\* BUILD FAILED' "$BUILD/xcodebuild.log" | head -30 >&2 || true
  die "xcodebuild 失败，详见 build/xcodebuild.log"
fi
grep -E 'warning: 未找到已暂存' "$BUILD/xcodebuild.log" && die "构建产物缺少内置引擎"
ok "$(grep -E '\*\* BUILD SUCCEEDED \*\*' "$BUILD/xcodebuild.log")"
echo "$engine_hash" >"$ENGINE_STAMP"

# 5. Export
log "5/7 导出 build/export.noindex/Soleil.app"
BUILT_APP="$DERIVED_DATA/Build/Products/Release/Soleil.app"
[ -d "$BUILT_APP" ] || die "未找到构建产物：$BUILT_APP"
archive_build_output "$EXPORT"
mkdir -p "$EXPORT"
ditto "$BUILT_APP" "$EXPORT/Soleil.app"

# 6. Zip
log "6/7 打包 zip"
ditto -c -k --sequesterRsrc --keepParent "$EXPORT/Soleil.app" "$EXPORT/Soleil.zip"
[ -s "$EXPORT/Soleil.zip" ] || die "zip 未生成"

# 7. Self-contained checks a–j on the final zip, so they describe what ships.
log "7/7 校验最终 zip"
"$SCRIPTS/verify_bundle.sh" "$EXPORT/Soleil.zip" || { archive_build_output "$EXPORT/Soleil.zip"; die "最终 zip 未通过校验"; }
ok "Soleil.zip SHA-256 $(shasum -a 256 "$EXPORT/Soleil.zip" | cut -d' ' -f1)"

echo
ok "完成"
printf '  %-11s %s（%s）\n' "Soleil.app" "$EXPORT/Soleil.app" "$(du -sh "$EXPORT/Soleil.app" | cut -f1)"
printf '  %-11s %s（%s）\n' "Soleil.zip" "$EXPORT/Soleil.zip" "$(du -sh "$EXPORT/Soleil.zip" | cut -f1)"
