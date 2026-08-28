# Watch build of the Cow Shadow Atlas plugin (long-running).
# Rebuilds main.js and www/mapviewer.bundle.js on every change to the plugin
# or the engine source. Press Ctrl+C to stop. Not minified; inline sourcemaps.
#
# Usage:  ./scripts/dev.ps1
$ErrorActionPreference = 'Stop'

$pluginDir = Split-Path -Parent $PSScriptRoot
Push-Location $pluginDir
try {
    if (-not (Test-Path 'node_modules')) {
        Write-Host 'Installing plugin dependencies (npm install)...' -ForegroundColor Cyan
        npm install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
    }

    Write-Host 'Starting esbuild in watch mode (Ctrl+C to stop)...' -ForegroundColor Cyan
    node esbuild.config.mjs
}
finally {
    Pop-Location
}
