#!/usr/bin/env bash
# Disposable emulator probe. No adb calls, no changes to the main Android build.
set -euo pipefail
here="$(cd -- "$(dirname -- "$0")" && pwd)"
android="$(cd -- "$here/../.." && pwd)"
cache="${GRADLE_USER_HOME:-$HOME/.gradle}"
gradle=("$cache"/wrapper/dists/gradle-9.6.0-bin/*/gradle-9.6.0/bin/gradle)
if [[ ! -x "${gradle[0]}" ]]; then
    printf 'Gradle 9.6.0 must already be cached.\n' >&2
    exit 1
fi
work="$(mktemp -d "${TMPDIR:-/tmp}/soleil-receiver.XXXXXXXX")"
cp -R "$here"/src "$here"/build.gradle "$here"/settings.gradle "$here"/gradle.properties "$work/"
mkdir -p "$work/gradle"
cp "$android/gradle/verification-metadata.xml" "$work/gradle/"
"${gradle[0]}" -p "$work" --offline --dependency-verification=strict --console=plain --max-workers=2 assembleDebug
apk="$work/build/outputs/apk/debug/soleil-receiver-debug.apk"
test -s "$apk"
printf '%s\n' "$apk"
