#!/bin/bash
set -euo pipefail
destination="$TARGET_BUILD_DIR/$CONTENTS_FOLDER_PATH/Helpers"
mkdir -p "$destination"
ditto "$BUILT_PRODUCTS_DIR/SoleilDockProxy" "$destination/SoleilDockProxy"
/usr/bin/codesign --force --sign - --timestamp=none "$destination/SoleilDockProxy"
