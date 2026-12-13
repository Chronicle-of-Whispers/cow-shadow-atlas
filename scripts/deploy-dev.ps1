# Fast local deploy for testing in a dev vault: production build (type check +
# esbuild, using the sibling cow-shadow-atlas-viewer checkout when present) and
# copy of the runtime files into release/, overwriting them in place.
#
# Point the dev vault's .obsidian/plugins/cow-shadow-atlas at release/ (junction)
# and toggle the plugin off/on in Obsidian after running this. data.json (the
# vault's plugin settings) in release/ is left untouched.
#
# Unlike release.ps1 this skips `npm ci` and builds against your local engine
# edits, so its output is for testing only, not reproducible.
#
# Usage:  ./scripts/deploy-dev.ps1
$ErrorActionPreference = 'Stop'

$pluginDir = Split-Path -Parent $PSScriptRoot
$releaseDir = Join-Path $pluginDir 'release'

Push-Location $pluginDir
try {
    & (Join-Path $PSScriptRoot 'build.ps1')

    New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null
    foreach ($file in @('manifest.json', 'main.js', 'styles.css')) {
        Copy-Item $file (Join-Path $releaseDir $file) -Force
    }

    Write-Host "Deployed to '$releaseDir' - reload the plugin in Obsidian." -ForegroundColor Green
}
finally {
    Pop-Location
}
