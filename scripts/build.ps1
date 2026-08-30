# Production build of the Cow Shadow Atlas plugin.
# Runs the type check and esbuild (via `npm run build`), producing main.js
# and www/mapviewer.bundle.js.
#
# Usage:  ./scripts/build.ps1
$ErrorActionPreference = 'Stop'

$pluginDir = Split-Path -Parent $PSScriptRoot
Push-Location $pluginDir
try {
    if (-not (Test-Path 'node_modules')) {
        Write-Host 'Installing plugin dependencies (npm install)...' -ForegroundColor Cyan
        npm.cmd install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
    }

    Write-Host 'Building plugin (production)...' -ForegroundColor Cyan
    npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "build failed with exit code $LASTEXITCODE" }

    Write-Host 'Build complete: main.js + www/mapviewer.bundle.js' -ForegroundColor Green
}
finally {
    Pop-Location
}
