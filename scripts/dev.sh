#!/usr/bin/env bash
# Watch build of the Cow Shadow Atlas plugin (long-running).
# Rebuilds main.js and www/mapviewer.bundle.js on every change to the plugin
# or the engine source. Press Ctrl+C to stop. Not minified; inline sourcemaps.
#
# Usage:  ./scripts/dev.sh
set -euo pipefail

plugin_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$plugin_dir"

if [ ! -d node_modules ]; then
  echo "Installing plugin dependencies (npm install)..."
  npm install
fi

echo "Starting esbuild in watch mode (Ctrl+C to stop)..."
node esbuild.config.mjs
