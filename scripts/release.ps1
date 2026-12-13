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
$previousMapViewerSrc = [Environment]::GetEnvironmentVariable('MAPVIEWER_SRC', 'Process')

Push-Location $pluginDir
try {
    # Start from the committed lockfile on every release. Reusing an existing
    # node_modules tree can produce an artifact that cannot be reproduced from
    # the release tag.
    Write-Host 'Installing locked plugin dependencies (npm ci)...' -ForegroundColor Cyan
    npm.cmd ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE" }

    # Build against the installed engine, never a sibling checkout, so the
    # published main.js is byte-reproducible from a bare clone of this repo.
    $engineSrc = Join-Path $pluginDir 'node_modules\cow-shadow-atlas-viewer\src'
    if (-not (Test-Path $engineSrc)) { throw "Installed MapViewer engine not found at '$engineSrc'." }
    $env:MAPVIEWER_SRC = $engineSrc

    & (Join-Path $PSScriptRoot 'build.ps1')

    foreach ($required in @('main.js', 'www\mapviewer.bundle.js')) {
        if (-not (Test-Path $required)) { throw "Expected build output '$required' not found." }
    }

    # Overwrite the runtime files in place instead of wiping the folder: a dev
    # vault may junction its plugin folder to release/, and Obsidian keeps the
    # plugin's settings (data.json) there.
    New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null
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
    if ($null -eq $previousMapViewerSrc) {
        Remove-Item Env:\MAPVIEWER_SRC -ErrorAction SilentlyContinue
    } else {
        $env:MAPVIEWER_SRC = $previousMapViewerSrc
    }
    Pop-Location
}
