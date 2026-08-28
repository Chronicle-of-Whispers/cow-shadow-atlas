#!/usr/bin/env bash
# Package a release build of the Cow Shadow Atlas plugin into
# cow-shadow-atlas/release, ready to be copied into an Obsidian
# vault's .obsidian/plugins/cow-shadow-atlas/ folder.
#
# Copies only the runtime-required files:
#   manifest.json, main.js, styles.css, www/, locales/
#
# Usage:  ./scripts/release.sh
set -euo pipefail

plugin_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$plugin_dir"

"$script_dir/build.sh"

for required in main.js www/mapviewer.bundle.js; do
  if [ ! -f "$required" ]; then
    echo "Expected build output '$required' not found." >&2
    exit 1
  fi
done

release_dir="$plugin_dir/release"
rm -rf "$release_dir"
mkdir -p "$release_dir"

echo "Copying release files to '$release_dir'..."

for file in manifest.json main.js styles.css; do
  cp "$file" "$release_dir/$file"
done

cp -r www "$release_dir/www"
cp -r locales "$release_dir/locales"

echo "Release contents:"
find "$release_dir" -type f | sed "s|^$release_dir/|  |"

echo "Release complete: $release_dir"
