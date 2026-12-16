#!/usr/bin/env bash
set -euo pipefail

if (( $# > 1 )); then
    printf '用法：%s [官方 nodejs-mobile ZIP]\n' "$0" >&2
    exit 2
fi

android_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
node_dir="$android_dir/nodejs-mobile"
if (( $# == 1 )); then
    archive="$(cd -- "$(dirname -- "$1")" && pwd)/$(basename -- "$1")"
    bash "$android_dir/scripts/fetch-node.sh" "$archive"
elif [[ ! -f "$node_dir/release.sha256" || ! -f "$node_dir/include/node/node.h" ||
        ! -f "$node_dir/bin/arm64-v8a/libnode.so" ]]; then
    if [[ "${SOLEIL_OFFLINE:-0}" == 1 ]]; then
        printf '离线构建缺少已校验的 nodejs-mobile 本地资源。\n' >&2
        exit 1
    fi
    bash "$android_dir/scripts/fetch-node.sh"
fi

set --
if [[ "${SOLEIL_OFFLINE:-0}" == 1 ]]; then set -- --offline; fi
"$android_dir/gradlew" "$@" -p "$android_dir" --console=plain --dependency-verification=strict \
    -PdeckRequireExistingDebugKeystore=true :app:assembleDebug

debug_dir="$android_dir/app/build/outputs/apk/debug"
artifact="$(node - "$debug_dir/output-metadata.json" <<'JS'
const { readFileSync } = require('node:fs');
const { applicationId, variantName, elements } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const [build] = elements;
if (applicationId !== 'dev.sshdeck.android' || variantName !== 'debug' ||
    elements.length !== 1 || !/^\d+\.\d+\.\d+$/.test(build.versionName) ||
    !Number.isSafeInteger(build.versionCode) || build.versionCode < 1 ||
    !/^[\w.-]+\.apk$/.test(build.outputFile)) throw new Error('Unexpected Android build metadata');
process.stdout.write(build.outputFile + '\tssh-deck-android-' + build.versionName + '-' + build.versionCode + '-debug.apk');
JS
)"
IFS=$'\t' read -r source_apk output_apk <<< "$artifact"
output_dir="$android_dir/build/outputs"
mkdir -p "$output_dir"
staged="$(mktemp "$output_dir/.ssh-deck-android.XXXXXX")"
cp "$debug_dir/$source_apk" "$staged"
chmod 644 "$staged"
mv -f "$staged" "$output_dir/$output_apk"
printf '%s\n' "$output_dir/$output_apk"
