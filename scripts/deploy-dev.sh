#!/usr/bin/env bash
# Fast local deploy for testing in a dev vault: production build (type check +
# esbuild, using the sibling cow-shadow-atlas-viewer checkout when present) and
# copy of the runtime files into release/, overwriting them in place.
#
# Point the dev vault's .obsidian/plugins/cow-shadow-atlas at release/ (symlink
# or junction) and toggle the plugin off/on in Obsidian after running this.
# data.json (the vault's plugin settings) in release/ is left untouched.
#
# Unlike release.sh this skips `npm ci` and builds against your local engine
# edits, so its output is for testing only, not reproducible.
#
# Usage:  ./scripts/deploy-dev.sh
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin_dir="$(dirname "$script_dir")"
cd "$plugin_dir"

bash "$script_dir/build.sh"

release_dir="$plugin_dir/release"
mkdir -p "$release_dir"
for file in manifest.json main.js styles.css; do
  cp "$file" "$release_dir/$file"
done

echo "Deployed to '$release_dir' - reload the plugin in Obsidian."
