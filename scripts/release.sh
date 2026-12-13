#!/usr/bin/env bash
# Package a release build of the Cow Shadow Atlas plugin into
# cow-shadow-atlas/release, ready to be copied into an Obsidian
# vault's .obsidian/plugins/cow-shadow-atlas/ folder.
#
# Copies only the runtime-required files:
#   manifest.json, main.js, styles.css
# (locales/ and the player page in www/ are inlined into main.js at build time)
#
# Usage:  ./scripts/release.sh
set -euo pipefail

plugin_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$plugin_dir"

# Start from the committed lockfile on every release. Reusing an existing
# node_modules tree can produce an artifact that cannot be reproduced from the
# release tag.
echo "Installing locked plugin dependencies (npm ci)..."
npm ci

# Build against the installed engine, never a sibling checkout, so the published
# main.js is byte-reproducible from a bare clone of this repo.
engine_src="$plugin_dir/node_modules/cow-shadow-atlas-viewer/src"
if [ ! -d "$engine_src" ]; then
  echo "Installed MapViewer engine not found at '$engine_src'." >&2
  exit 1
fi
export MAPVIEWER_SRC="$engine_src"

bash "$script_dir/build.sh"

for required in main.js www/mapviewer.bundle.js; do
  if [ ! -f "$required" ]; then
    echo "Expected build output '$required' not found." >&2
    exit 1
  fi
done

release_dir="$plugin_dir/release"
# Overwrite the runtime files in place instead of wiping the folder: a dev
# vault may junction its plugin folder to release/, and Obsidian keeps the
# plugin's settings (data.json) there.
mkdir -p "$release_dir"

echo "Copying release files to '$release_dir'..."

for file in manifest.json main.js styles.css; do
  cp "$file" "$release_dir/$file"
done

echo "Release contents:"
find "$release_dir" -type f | sed "s|^$release_dir/|  |"

echo "Release complete: $release_dir"
