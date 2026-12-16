#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
version=v18.20.4
name="nodejs-mobile-$version-android.zip"
sha256=bd7321eaa1a7602fbe0bb87302df2d79d87835cf4363fbdd17c350dbb485c2af
scratch=$(mktemp -d "${TMPDIR:-/tmp}/sshdeck-node.XXXXXXXX")
archive="$scratch/$name"
if [ "$#" -gt 1 ]; then
    echo "usage: $0 [official-release-zip]" >&2
    exit 2
elif [ "$#" -eq 1 ]; then
    cp "$1" "$archive"
else
    curl --fail --silent --show-error --location --retry 2 \
        "https://github.com/nodejs-mobile/nodejs-mobile/releases/download/$version/$name" -o "$archive"
fi
printf '%s  %s\n' "$sha256" "$archive" | shasum -a 256 --check --status
mkdir -p nodejs-mobile
unzip -oq "$archive" 'bin/arm64-v8a/*' 'include/node/*' -d nodejs-mobile
printf '%s\n' "$sha256" > nodejs-mobile/release.sha256
mkdir -p "_rubbish/$(date +%F)"
mv "$scratch" "_rubbish/$(date +%F)/$(basename "$scratch")"
