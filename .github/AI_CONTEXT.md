# AI Project Context

This document contains concise technical context for coding agents working on this project.

Source code, configuration, and installed dependencies are authoritative if they conflict with this document.

## Purpose

`cow-shadow-atlas` is a desktop-only Obsidian plugin (id `cow-shadow-atlas`, "Chronicle of Whispers - Shadow Atlas") for running tabletop RPG battle maps stored in a vault, with fog of war, pins/objects, and a grid. It hosts a local HTTP + WebSocket server so players on the LAN open a read-only browser "player" page that mirrors the DM's map live.

## Architecture

Two cooperating halves bundled into one plugin:

- **Obsidian/TypeScript host** (`src/main.ts`, `src/view/`, `src/settings-tab.ts`): plugin lifecycle, the `.samap` FileView, settings, and all overlay-share orchestration.
- **Local server (Node/JS)** (`src/server/`): a `Server` facade wiring four collaborators — `MapRegistry` (which maps exist / resource paths), `MapStore` (per-map disk artefacts), `ShareController` (active-map selection + WS broadcasts), `HttpServer` (http + ws serving players).
- **MapViewer engine**: NOT in this repo. It lives in the sibling folder `../cow-shadow-atlas-viewer/src` and is bundled in at build time via esbuild aliases (`mapviewer` → `map-viewer-element.js`, `three` → the vendored three.js module). See that project's `AI_CONTEXT.md`.

`src/player.entry.ts` is a separate browser entry that only registers `<map-viewer>` for the player page.

## Important modules

- `src/main.ts` — plugin class `CowShadowAtlas`: `onload`/`onunload`, `Settings`/`DEFAULT_SETTINGS`, server startup, view registration, `.samap` file-event handling, and the whole overlay-share system (`registerOverlayShareMenus`, inline reading-mode share icons, `OverlayShareEntry`).
- `src/view/view.ts` — `View` (FileView for `.samap`, type `cow-shadow-atlas-view`): hosts `<map-viewer>`, header actions (share / live view / live pan-zoom), `onPaneMenu` share, pin-popover share.
- `src/view/share-dock-view.ts` — `ShareDockView` (type `cow-shadow-atlas-share-dock`): current share + history with icon buttons and video controls.
- `src/view/server-storage-adapter.ts` — bridges the engine's StorageAdapter to one map's server-side resources.
- `src/view/vault-map-storage-adapter.ts`, `live-broadcaster.ts`, `map-image-cache.ts`, `obsidian-link-provider.ts` — vault persistence bridge, live WS forwarding, base-image blob cache, and the vault link/markdown bridge exposed to the viewer.
- `src/server/` — `server.js`, `http-server.js`, `map-registry.js`, `map-store.js`, `share-controller.js`.
- `src/shared/` — plain JS shared by host and server: `constants.js` (`DEFAULT_PORT_RANGE`, `DEFAULT_BIND_HOST`), `event-emitter.js`, `mime.js`, `tools.js`.
- `locales/en-us.json`, `locales/de-at.json` — plugin UI strings.
- `www/index.html`, `www/mapviewer.bundle.js` — the served read-only player page (bundle is generated).

## Data flow and state ownership

- The DM opens a `.samap` in `View`, which mounts `<map-viewer>` and wires a `ServerStorageAdapter` so engine saves (objects, fog) go through the server/`MapStore` to disk.
- Edits emit engine events; `LiveBroadcaster` forwards live cursor / object-transform / camera state to `ShareController`, which broadcasts over WebSocket to connected player pages.
- `ShareController` owns active-map selection and per-map live camera state (`liveCameraByMap`); the plugin re-emits `mapShared` as the `cow-shadow-atlas-samap-shared` workspace event so views can update their header state.
- Overlay share (non-map html/image/video/notes): host builds an `OverlayShareEntry`, sends it via `ShareController.setActiveOverlay`; binary assets are served from `/overlay-assets/:id`; the player renders it (WS key `sharedOverlay`) and locks map input while open.
- Map registration: `onLayoutReady` runs `readMapDefinitionFiles()` (parses every `.samap`, registers id→path); a `layoutReady` flag then gates the vault `create` handler so startup create-bursts are ignored.

## Persistent data and compatibility

- Plugin `Settings` are persisted through Obsidian's `loadData`/`saveData` (see `DEFAULT_SETTINGS` in `main.ts`): `language`, `mapStyle`, port mode/fixed port/range, `allowLanAccess`, `defaultLiveView`, `layerTemplates` + `fogTemplatePosition`/`fogTemplateVisible`, `mapShareHistoryLimit`/`overlayShareHistoryLimit`, `showInlineShareButton`, `pinShapes`, and the persisted `shareState` snapshot.
- Per-map data on disk (owned by `MapStore`): the `.samap` definition file (JSON, `{ id, map: { file } }`), the base map image, the fog mask (compact `fog.bin`; a legacy PNG path also exists), and the engine object graph (`objects.json`). Resources live in a hidden per-map folder `<mapFolder>/.cow-shadow-atlas/<id>/`.
- `.samap` files carry a stable `id`; deletion/duplication is reconciled via `MapRegistry`. Fog masks are stored as 1-byte-per-pixel grayscale (`{ w, h, d: ArrayBuffer }`) and expanded to RGBA on load.

## Obsidian integration

- Registers extension `samap` → view type `cow-shadow-atlas-view`; two views: the map `View` and `ShareDockView`.
- Commands: `open-cow-shadow-atlas-view` (Open map), `open-cow-shadow-atlas-share-dock` (Open share dock), `share-cow-shadow-atlas-map` (Share current map with players), `share-active-tab-in-shadow-atlas`.
- Menus/events: file-menu, editor-menu, leaf-menu, and reading-mode `contextmenu` share actions (all funneled through `addShareMenuItemOnce`); `active-leaf-change` toggles a body class hiding the status bar for map views.
- Duplicate map tabs are resolved in `View.onLoadFile`: the tab is already created, so the duplicate is revealed/closed after the fact (public API only, brief flash). There is no setting for this.
- `manifest.json`: `isDesktopOnly: true`, `minAppVersion: 1.8.7`.

## Development commands

Run from `cow-shadow-atlas/`:

- `node esbuild.config.mjs` (or `npm run dev`) — watch build; emits `main.js` + `www/mapviewer.bundle.js` with inline source maps.
- `npm run build` — runs `tsc -noEmit -skipLibCheck` then `node esbuild.config.mjs production` (minified, no source maps). Use this for the real build; `node esbuild.config.mjs production` alone skips the type check.
- `npm run version` — `version-bump.mjs`, then stages `manifest.json versions.json`.
- Wrapper scripts in `scripts/`: `build.ps1`/`build.sh`, `dev.ps1`/`dev.sh`, `release.ps1`/`release.sh`, and `test-engine.ps1`/`test-engine.sh` (the test scripts run the viewer's test suite; this project itself has no unit tests). Release scripts always run `npm ci` and force the lockfile-installed viewer source.
- Override the engine source location with the `MAPVIEWER_SRC` env var if the sibling folder layout differs.
- `.node-version` pins the canonical release runtime. Pushing a numeric version tag triggers `.github/workflows/release.yml`, which validates version metadata, packages from the committed lockfile, attests all runtime assets, and creates the GitHub release.

## Important decisions

- Single source of truth for the engine: the plugin imports the sibling viewer source directly and bundles it, rather than vendoring a copy, so both stay in sync. `three` is aliased to one vendored module to avoid duplicate three.js instances breaking `instanceof`.
- The server is a thin facade delegating to focused collaborators, keeping WebSocket concerns out of disk I/O (`MapStore` notifies changes via an injected callback).
- Live features (cursor, pan/zoom, overlay share) are pushed over WS; late-joining players are snapped to remembered per-map live camera state.
- Live pan & zoom is intentionally in-memory only (not persisted, no setting).

## Known constraints and traps

- `main.js` and `www/mapviewer.bundle.js` are build outputs — never edit them directly; edit `src/**` or the sibling viewer `src/**` and rebuild.
- Changes to the engine (`../cow-shadow-atlas-viewer/src/**`) only take effect after rebuilding this plugin.
- Production builds are minified: verify code landed in a bundle by grepping for string literals, not class names.
- GitHub release assets must come from the tag-triggered release workflow; do not upload a locally built `main.js` or `styles.css`.
- The server may fail to bind if every port in the configured range is taken; the plugin catches this and continues with sharing disabled (a Notice is shown) rather than aborting load.
- Desktop-only: relies on `FileSystemAdapter.getBasePath()` and Node `fs`; there is no mobile support.
- i18n strings must be kept in sync across `locales/en-us.json` and `locales/de-at.json` (plugin) and the engine's own i18n.
