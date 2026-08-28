# Run the map-viewer engine test suite (and lint) from the plugin workspace.
# The engine lives in a sibling folder; this script resolves it the same way
# esbuild.config.mjs does (MAPVIEWER_SRC override, else ../cow-shadow-atlas-viewer).
#
# Usage:  ./scripts/test-engine.ps1
$ErrorActionPreference = 'Stop'

$pluginDir = Split-Path -Parent $PSScriptRoot

if ($env:MAPVIEWER_SRC) {
    # MAPVIEWER_SRC points at the engine's `src` folder; the repo is its parent.
    $engineDir = Split-Path -Parent (Resolve-Path $env:MAPVIEWER_SRC)
} else {
    $engineDir = Resolve-Path (Join-Path $pluginDir '..\cow-shadow-atlas-viewer')
}

$testsDir = Join-Path $engineDir 'tests'
if (-not (Test-Path $testsDir)) {
    throw "Engine tests not found at '$testsDir'. Set MAPVIEWER_SRC to the engine 'src' folder."
}

Push-Location $testsDir
try {
    if (-not (Test-Path 'node_modules')) {
        Write-Host 'Installing engine test dependencies (npm install)...' -ForegroundColor Cyan
        npm install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
    }

    Write-Host 'Running engine tests...' -ForegroundColor Cyan
    npm test
    if ($LASTEXITCODE -ne 0) { throw "Engine tests failed with exit code $LASTEXITCODE" }

    Write-Host 'Running engine lint...' -ForegroundColor Cyan
    npm run lint
    if ($LASTEXITCODE -ne 0) { throw "Engine lint failed with exit code $LASTEXITCODE" }

    Write-Host 'Engine tests + lint passed.' -ForegroundColor Green
}
finally {
    Pop-Location
}
