#!/bin/bash
# Regenerates Soleil.xcodeproj from project.yml. Never edit the .xcodeproj by hand.

source "$(dirname "$0")/common.sh"

require_tool xcodegen
cd "$ROOT"
xcodegen generate --spec project.yml --quiet
ok "已生成 Soleil.xcodeproj"
