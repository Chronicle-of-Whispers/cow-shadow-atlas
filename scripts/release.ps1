# Package a release build of the Cow Shadow Atlas plugin into
# cow-shadow-atlas/release, ready to be copied into an Obsidian
# vault's .obsidian/plugins/cow-shadow-atlas/ folder.
#
# Copies only the runtime-required files:
#   manifest.json, main.js, styles.css
# (locales/ and the player page in www/ are inlined into main.js at build time)
#
# Usage:  ./scripts/release.ps1
$ErrorActionPreference = 'Stop'

$pluginDir = Split-Path -Parent $PSScriptRoot
$releaseDir = Join-Path $pluginDir 'release'

Push-Location $pluginDir
try {
    # Build against the installed engine, never a sibling checkout, so the
    # published main.js is byte-reproducible from a bare clone of this repo.
    $engineSrc = Join-Path $pluginDir 'node_modules\cow-shadow-atlas-viewer\src'
    if (-not (Test-Path $engineSrc)) {
        Write-Host 'Installing plugin dependencies (npm install)...' -ForegroundColor Cyan
        npm install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
    }
    $env:MAPVIEWER_SRC = $engineSrc

    & (Join-Path $PSScriptRoot 'build.ps1')

    foreach ($required in @('main.js', 'www\mapviewer.bundle.js')) {
        if (-not (Test-Path $required)) { throw "Expected build output '$required' not found." }
    }

    if (Test-Path $releaseDir) {
        Remove-Item $releaseDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $releaseDir | Out-Null
    $releaseDir = (Resolve-Path $releaseDir).Path

    Write-Host "Copying release files to '$releaseDir'..." -ForegroundColor Cyan

    foreach ($file in @('manifest.json', 'main.js', 'styles.css')) {
        Copy-Item $file (Join-Path $releaseDir $file)
    }

    Write-Host 'Release contents:' -ForegroundColor Green
    Get-ChildItem $releaseDir -Recurse -File | ForEach-Object {
        Write-Host ('  ' + $_.FullName.Substring($releaseDir.Length + 1))
    }

    Write-Host "Release complete: $releaseDir" -ForegroundColor Green
}
finally {
    Remove-Item Env:\MAPVIEWER_SRC -ErrorAction SilentlyContinue
    Pop-Location
}
