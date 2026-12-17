#!/bin/bash
# Xcode build phase "Embed FreeRDP engine": copies the staged engine
# (build/engine.noindex, produced by scripts/build_freerdp.sh) into the app bundle.
# Xcode signs the outer app afterwards; the helper and dylibs keep the ad-hoc
# signatures stage_engine.sh gave them.
#
# Frameworks/ is mirrored with --delete: the app embeds nothing else there.

source "$(dirname "$0")/common.sh"

DEST="${TARGET_BUILD_DIR:?只能在 Xcode 构建阶段中运行}/${CONTENTS_FOLDER_PATH:?}"
STAGED_BIN="$ENGINE_STAGE/Helpers/$HELPER_APP_NAME/Contents/MacOS/$HELPER_EXEC_NAME"

if [ ! -x "$STAGED_BIN" ]; then
  echo "warning: 未找到已暂存的 FreeRDP 引擎（${STAGED_BIN}）。请先运行 scripts/build_freerdp.sh；本次构建的 Soleil 不含内置引擎，只能在设置里改用 Homebrew 或自定义引擎。"
  exit 0
fi

mkdir -p "$DEST/Helpers" "$DEST/Frameworks"
rsync -a --delete "$ENGINE_STAGE/Helpers/" "$DEST/Helpers/"
rsync -a --delete "$ENGINE_STAGE/Frameworks/" "$DEST/Frameworks/"
echo "已嵌入引擎：$(find "$DEST/Frameworks" -name '*.dylib' | wc -l | tr -d ' ') 个 dylib → $DEST"
