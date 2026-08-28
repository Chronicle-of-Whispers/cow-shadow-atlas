#!/usr/bin/env bash
# Run the map-viewer engine test suite (and lint) from the plugin workspace.
# The engine lives in a sibling folder; this script resolves it the same way
# esbuild.config.mjs does (MAPVIEWER_SRC override, else ../cow-shadow-atlas-viewer).
#
# Usage:  ./scripts/test-engine.sh
set -euo pipefail

plugin_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ -n "${MAPVIEWER_SRC:-}" ]; then
  # MAPVIEWER_SRC points at the engine's `src` folder; the repo is its parent.
  engine_dir="$(cd "$(dirname "$MAPVIEWER_SRC")" && pwd)"
else
  engine_dir="$(cd "$plugin_dir/../cow-shadow-atlas-viewer" && pwd)"
fi

tests_dir="$engine_dir/tests"
if [ ! -d "$tests_dir" ]; then
  echo "Engine tests not found at '$tests_dir'. Set MAPVIEWER_SRC to the engine 'src' folder." >&2
  exit 1
fi

cd "$tests_dir"

if [ ! -d node_modules ]; then
  echo "Installing engine test dependencies (npm install)..."
  npm install
fi

echo "Running engine tests..."
npm test

echo "Running engine lint..."
npm run lint

echo "Engine tests + lint passed."
