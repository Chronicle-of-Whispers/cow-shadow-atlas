# Building Shadow Atlas

This document describes how to build, watch, and test the two projects in this
workspace. Every step has a copy‑pasteable command and a ready‑made script in
[`scripts/`](scripts/).

> TL;DR: run `npm run build` (or `scripts/build.ps1` / `scripts/build.sh`). It
> type-checks with `tsc -noEmit` and then bundles with esbuild, producing
> `main.js` and `www/mapviewer.bundle.js`.

---

## 1. The two projects

| Project | Location | What it is | Build step |
| --- | --- | --- | --- |
| **Viewer (engine)** | `<workspace>/cow-shadow-atlas-viewer` | Vanilla JS ES‑module Three.js map renderer. Exposes the `<map-viewer>` custom element. | **None** — consumed directly as source. |
| **Shadow Atlas (plugin)** | `<workspace>/cow-shadow-atlas` | TypeScript Obsidian plugin that **bundles the engine** and adds a local share server. | esbuild. |

The engine has **no compile/bundle step of its own**. The plugin's esbuild config
imports the engine source directly (via an `alias`) and bundles it in. The engine
is the single source of truth; you never copy engine files into the plugin.

### How the plugin finds the engine

`esbuild.config.mjs` resolves the engine source in this order:

1. `$MAPVIEWER_SRC`, if set.
2. `<plugin>/../cow-shadow-atlas-viewer/src` — a sibling checkout, if one exists.
3. `<plugin>/node_modules/cow-shadow-atlas-viewer/src`.

The engine is declared in `package.json` as a git dependency pinned to a tag, so
`npm install` fetches it and **a bare clone of this repository builds on its
own**. The sibling checkout simply takes precedence when present, so edits to the
engine are picked up without reinstalling.

---

## 2. Prerequisites

- **Node.js 24.19.0** and **npm** (the canonical release version is pinned in
  `.node-version`; the plugin targets `es2022`).
- Plugin dependencies installed: `npm install` inside the plugin folder.
- (Optional, only for engine tests) dependencies in `cow-shadow-atlas-viewer/tests`.

The provided scripts run `npm install` automatically when `node_modules` is
missing, so you usually do not need to install manually.

### Getting the sources

Building the plugin needs nothing but this repository — `npm install` pulls the
engine from its own public repository:

```sh
git clone https://github.com/Chronicle-of-Whispers/cow-shadow-atlas.git
cd cow-shadow-atlas
npm install
npm run build
```

That reproduces the `main.js`, `manifest.json` and `styles.css` published on the
release page.

To work on the **engine** as well, clone it as a sibling folder. It then takes
precedence over the installed copy, so your edits apply on the next build:

```sh
cd ..
git clone https://github.com/Chronicle-of-Whispers/cow-shadow-atlas-viewer.git
```

When you are done, bump the tag in the plugin's `cow-shadow-atlas-viewer`
dependency so a bare clone picks up the new engine version.

---

## 3. Build the plugin (the main artifact)

From the **plugin folder**:

```powershell
# Windows / PowerShell
npm run build
```

```bash
# bash
npm run build
```

Or use the wrapper scripts (recommended for agents — they handle `npm install`,
the working directory, and exit codes):

```powershell
./scripts/build.ps1        # Windows
```

```bash
./scripts/build.sh         # bash
```

To skip the type check during quick local iteration, invoke esbuild directly:

```bash
node esbuild.config.mjs production
```

### Outputs

| File | Used by |
| --- | --- |
| `main.js` | The Obsidian plugin entry (CommonJS, Node/Electron). |
| `www/mapviewer.bundle.js` | The standalone read‑only **player** page (ESM, browser); inlined into `main.js`. |

A successful build exits with code **0**. Treat any non‑zero exit as a failure.

### esbuild contexts (for reference)

`esbuild.config.mjs` builds two bundles in one run:

1. **www/mapviewer.bundle.js** — entry `src/player.entry.ts`, format `esm`,
   platform `browser`. Built **first**, because main.js inlines its output.
2. **main.js** — entry `src/main.ts`, format `cjs`, platform `node`.

Both alias `mapviewer` → the engine's `map-viewer-element.js` and `three` → the
engine's vendored `three.module.js` (so Three.js is deduped to one instance).

The player page (`www/index.html` + `www/mapviewer.bundle.js`) and the label
files in `locales/` are inlined into `main.js` — the former via the `www-assets`
esbuild plugin, the latter via plain JSON imports. Obsidian installs only
`main.js`, `manifest.json` and `styles.css` from a release, so nothing may be
loaded from disk next to the plugin at runtime.

---

## 4. `npm run build` runs a type check first

`package.json`'s `build` script runs `tsc -noEmit` **before** esbuild:

```json
"build": "tsc -noEmit -skipLibCheck && node esbuild.config.mjs production"
```

`scripts/build.ps1` / `scripts/build.sh` run `npm run build`, so they include the
type check too. If `tsc` ever fails after a change, fix the type error rather
than bypassing the gate — running esbuild directly
(`node esbuild.config.mjs production`) skips the check entirely and should only
be used for quick local iteration.

---

## 5. Watch / dev build

For iterative work, run esbuild in watch mode (no minify, inline sourcemaps):

```powershell
node esbuild.config.mjs            # any arg other than "production" = watch
```

Wrapper scripts:

```powershell
./scripts/dev.ps1          # Windows (long‑running; Ctrl+C to stop)
```

```bash
./scripts/dev.sh           # bash
```

The watcher rebuilds `main.js` and `www/mapviewer.bundle.js` on every change to
the plugin **or** the engine source.

---

## 6. Tests & lint (engine)

Automated tests live in the **engine** repo, not the plugin.

```powershell
# from cow-shadow-atlas-viewer/tests
npm install        # first time only
npm test           # node --test runner
npm run lint       # eslint over src + tests
```

Wrapper script (resolves the engine path for you):

```powershell
./scripts/test-engine.ps1     # Windows
```

```bash
./scripts/test-engine.sh      # bash
```

The plugin itself has no unit tests; validate it by building (section 3) and
loading it in Obsidian.

---

## 7. Running the engine standalone (no plugin)

The engine ships an `index.html` demo. Serve `cow-shadow-atlas-viewer/` over HTTP
(ES modules need a server, not `file://`):

```powershell
# from cow-shadow-atlas-viewer/
python scripts/startServer.py      # serves on http://localhost:8000
```

Then open `http://localhost:8000/index.html`.

---

## 8. Quick reference

| Task | Command | Script |
| --- | --- | --- |
| Production build | `node esbuild.config.mjs production` | `scripts/build.ps1` / `.sh` |
| Watch build | `node esbuild.config.mjs` | `scripts/dev.ps1` / `.sh` |
| Clean release package | `npm ci && npm run build` | `scripts/release.ps1` / `.sh` |
| Deploy to dev vault (`release/`) | build + copy runtime files | `scripts/deploy-dev.ps1` / `.sh` |
| Engine tests | `cd cow-shadow-atlas-viewer/tests && npm test` | `scripts/test-engine.ps1` / `.sh` |
| Engine lint | `cd cow-shadow-atlas-viewer/tests && npm run lint` | — |
| Engine demo | `python cow-shadow-atlas-viewer/scripts/startServer.py` | — |

### Common gotchas

- `Cannot find module .../cow-shadow-atlas-viewer/src` → the engine folder is not
  at the expected sibling path; set `MAPVIEWER_SRC` to the engine `src` folder.
- Prod build **minifies**, so class names are mangled. To confirm something is in
  the bundle, grep for string literals / method names, not class names.
- Edits to engine files take effect in the plugin only after a rebuild (or while
  the watcher is running).

---

## 9. Publishing a release

Version bump, commit and tag in one step (`.npmrc` drops the `v` prefix, and the
`version` script syncs `manifest.json` / `versions.json`), then push the tag:

```bash
npm version patch        # or minor / major / 1.2.3
git push --follow-tags
```

Do not upload locally built assets to GitHub. Update `package.json`,
`manifest.json`, and `versions.json` to the same version, commit the changes,
then push a matching tag such as `1.1.1`.

`.github/workflows/release.yml` checks that the tag and version metadata agree,
installs exactly `package-lock.json` with `npm ci`, builds against the installed
MapViewer package on the Node.js version pinned in `.node-version`, and runs the
source lint. It then generates GitHub artifact attestations and creates the
release from the same `main.js`, `manifest.json`, and `styles.css` bytes.

The local `scripts/release.ps1` / `.sh` scripts use the same clean-install and
installed-engine rules for reproducibility, but their output is for local
inspection only; the tag workflow is the publisher.

### Testing in a dev vault

Junction the vault's `.obsidian/plugins/cow-shadow-atlas` to `release/` and run
`scripts/deploy-dev.ps1` / `.sh` after each change, then toggle the plugin off/on.
It builds against the sibling engine checkout and overwrites only `main.js`,
`manifest.json` and `styles.css`; Obsidian's `data.json` in `release/` is kept
(the release scripts keep it too).
