#!/bin/bash
# Xcode post-build: puts SoleilAgent.app (scripts/build_mac_agent.sh) into Contents/Helpers.
set -euo pipefail
app="$("${SRCROOT}/scripts/build_mac_agent.sh")"
destination="$TARGET_BUILD_DIR/$CONTENTS_FOLDER_PATH/Helpers"
mkdir -p "$destination"
rm -rf "$destination/SoleilAgent.app"
ditto "$app" "$destination/SoleilAgent.app"
