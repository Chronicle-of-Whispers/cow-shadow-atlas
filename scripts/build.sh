#!/usr/bin/env bash
# Production build of the Cow Shadow Atlas plugin.
# Runs the type check and esbuild (via `npm run build`), producing main.js
# and www/mapviewer.bundle.js.
#
# Usage:  ./scripts/build.sh
set -euo pipefail

plugin_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$plugin_dir"

if [ ! -d node_modules ]; then
  echo "Installing plugin dependencies (npm install)..."
  npm install
fi

echo "Building plugin (production)..."
npm run build

echo "Build complete: main.js + www/mapviewer.bundle.js"
