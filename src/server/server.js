'use strict'

import * as fs from "fs/promises";
import * as path from "path";
import { EventEmitter } from '../shared/event-emitter.js';
import { HttpServer } from './http-server.js';
import { DEFAULT_PORT_RANGE, DEFAULT_BIND_HOST } from '../shared/constants.js';
import { MapRegistry } from './map-registry.js';
import { MapStore } from './map-store.js';
import { ShareController } from './share-controller.js';
import { BUILTIN_PIN_SHAPES } from 'mapviewer-pin-shapes';
import wwwAssets from 'www-assets';

// Re-exported for backwards compatibility; the canonical definition now lives in
// ./shared/constants.js and is shared with the http server.
export { DEFAULT_PORT_RANGE } from '../shared/constants.js';

/**
 * Facade wiring together the four collaborators that make up the Cow Shadow Atlas server:
 *
 *  - {@link MapRegistry}    – which maps exist and where their files / resources live
 *  - {@link MapStore}       – reading & writing every per-map artefact on disk
 *  - {@link ShareController} – active-map selection + all websocket broadcasts
 *  - {@link HttpServer} – the actual http + ws server serving players
 *
 * The Obsidian plugin and the http layer talk to this single object; it owns only
 * the cross-cutting state (label data, port range, bind host, the http server
 * instance) and delegates everything else.
 */
export class Server extends EventEmitter
{
    constructor(_rootPath, _vaultPath, _labelData = {})
    {
        super();
        this.labelData = _labelData;
        this.rootPath = _rootPath;
        this.vaultPath = _vaultPath;

        this.httpServer = null;

        // UI language ('de' | 'en') pushed to player pages so they match the
        // plugin's configured/auto-detected Obsidian language. Updated via
        // setViewerLanguage() from the plugin.
        this.viewerLanguage = 'en';

        // The plugin's Settings.pinShapes list (built-ins by id + custom
        // uploads with a `file` name), pushed from the plugin via
        // setPinShapes(). `pinsRev` is bumped on every change so player pages
        // can cheaply detect a stale /pins list without re-fetching on every
        // config message.
        this.pinShapes = [];
        this.pinsRev = 0;

        // Latest Live Pan & Zoom state per map (mapId -> { active, x, y, zoom }).
        // Remembered so a player that loads/joins after the DM enabled the sync
        // still gets locked + snapped to the DM's view on connect.
        this.liveCameraByMap = {};

        // Configurable port range + bind host used when (re)binding the local
        // server. Set via setPortRange()/setBindHost() (e.g. from the plugin
        // settings) before calling init().
        this.portRange = { ...DEFAULT_PORT_RANGE };
        this.bindHost = DEFAULT_BIND_HOST;

        this.registry = new MapRegistry(_vaultPath);
        this.share = new ShareController(
            () => this.httpServer,
            (event, data) => this.emit(event, data),
            () => this.portRange,
            () => this.bindHost,
        );
        this.store = new MapStore(
            this.registry,
            _vaultPath,
            (mapId) => this.share.notifyMapDataChanged(mapId),
        );
    }

    // ── Socket response payloads (consumed by the http/ws layer) ──────────────

    buildSocketResponseObject_ActiveMaps()
    {
        return this.share.buildActiveMapsResponse();
    }

    buildSocketResponseObject_AvailableMaps()
    {
        // Only the ids — the registry entries also carry vault-relative file paths,
        // which must not be handed to player clients.
        return { availableMaps: this.registry.all.map((m) => ({ id: m.id })) };
    }

    buildSocketResponseObject_Config()
    {
        return { config: { lang: this.viewerLanguage, pinsRev: this.pinsRev } };
    }

    buildSocketResponseObject_SharedOverlay()
    {
        return this.share.buildActiveOverlayResponse();
    }

    /**
     * One socket message per map that currently has an active Live Pan & Zoom
     * session, so a freshly connected/loaded player snaps to the DM's view and
     * locks its own input immediately (not only on the DM's next move).
     */
    buildSocketResponseObjects_LiveCameras()
    {
        return Object.entries(this.liveCameraByMap).map(
            ([mapId, data]) => ({ camera: { mapId, ...data } }),
        );
    }

    /**
     * Set the UI language ('de' | 'en') for player pages and push it to all
     * connected clients so an open player view switches immediately.
     */
    setViewerLanguage(_lang)
    {
        const lang = _lang === 'de' ? 'de' : 'en';
        if (lang === this.viewerLanguage) return;
        this.viewerLanguage = lang;
        this.httpServer?.sendDataToClients(this.buildSocketResponseObject_Config());
    }

    /**
     * Replace the pin icon set served to player pages (`/pins`, `/pins/<id>`)
     * and bump `pinsRev` so connected clients know to re-fetch the list. `_defs`
     * is the plugin's raw Settings.pinShapes array (built-ins by id + custom
     * uploads with a `file` name) — built-in SVG content is resolved from the
     * MapViewer engine's own table, not stored here.
     */
    setPinShapes(_defs)
    {
        this.pinShapes = Array.isArray(_defs) ? _defs : [];
        this.pinsRev++;
        this.httpServer?.sendDataToClients(this.buildSocketResponseObject_Config());
    }

    /** Resolve the current pin list into the client-facing shape (inline SVG for built-ins and tinted custom SVGs, a `/pins/<id>` URL for other custom uploads). */
    getPinShapes()
    {
        return this.pinShapes.map((pin) => {
            if (pin.builtin) {
                const builtin = BUILTIN_PIN_SHAPES[pin.id];
                if (!builtin) return null;
                return { id: pin.id, name: builtin.name, nameKey: builtin.nameKey, aspect: builtin.aspect, svg: builtin.svg, builtin: true };
            }
            if (pin.svg) return { id: pin.id, name: pin.name, aspect: pin.aspect, svg: pin.svg };
            return { id: pin.id, name: pin.name, aspect: pin.aspect, src: `/pins/${pin.id}` };
        }).filter(Boolean);
    }

    /** Resolve a custom pin's on-disk file path by id, or null if unknown/built-in/served as inline SVG. */
    getPinFilePath(_id)
    {
        const pin = this.pinShapes.find((p) => p.id === _id && !p.builtin && p.file);
        // SVG uploads are served as a tinted inline template (see setPinShapes/getPinShapes),
        // never as the raw file — serving arbitrary user SVG same-origin would be an XSS vector.
        if (!pin || pin.mimeType === 'image/svg+xml') return null;
        return path.join(this.rootPath, 'pins', pin.file);
    }

    // ── Share / broadcast ─────────────────────────────────────────────────────

    setActiveMap(_mapId, _target = 'default') { this.share.setActiveMap(_mapId, _target); }
    isMapShared(_mapId) { return this.share.isMapShared(_mapId); }
    broadcastCursor(_mapId, _data) { this.share.broadcastCursor(_mapId, _data); }
    broadcastObjectTransform(_mapId, _data) { this.share.broadcastObjectTransform(_mapId, _data); }
    broadcastVideoState(_mapId, _data) { this.share.broadcastVideoState(_mapId, _data); }
    broadcastCamera(_mapId, _data)
    {
        // Remember the latest activation/state so we can replay it to clients that
        // connect later; a deactivation (active === false) clears it.
        if (_data && _data.active === false) {
            delete this.liveCameraByMap[_mapId];
        } else {
            this.liveCameraByMap[_mapId] = { ..._data };
        }
        this.share.broadcastCamera(_mapId, _data);
    }
    forceMapUpdate(_mapId) { this.share.forceMapUpdate(_mapId); }
    getShareInfo() { return this.share.getShareInfo(); }
    setActiveOverlay(_overlay, _asset = null) { this.share.setActiveOverlay(_overlay, _asset); }
    clearActiveOverlay() { this.share.clearActiveOverlay(); }
    getOverlayAsset(_assetId) { return this.share.getOverlayAsset(_assetId); }
    updateActiveOverlayState(_patch) { this.share.updateActiveOverlayState(_patch); }

    // ── Map registry ──────────────────────────────────────────────────────────

    registerMap(_id, _filePath) { return this.registry.register(_id, _filePath); }
    getRegisteredMapInformation(_mapId) { return this.registry.findById(_mapId); }
    getRegisteredMapInformationByPath(_filePath) { return this.registry.findByPath(_filePath); }
    updateRegisteredMapPath(_oldMapPath, _newMapPath) { this.registry.updatePath(_oldMapPath, _newMapPath); }
    getMapResourcePath(_mapId) { return this.registry.getResourcePath(_mapId); }

    async deleteMap(_filePath)
    {
        const registeredMap = this.registry.findByPath(_filePath);
        if (!registeredMap)
            return;
        // Compute the resource path while the entry is still registered, then
        // remove the folder. We have to add "force: true" to work correctly with
        // OneDrive folders.
        const mapResourcePath = this.registry.getResourcePath(registeredMap.id);
        if (mapResourcePath)
            await fs.rm(mapResourcePath, { recursive: true, force: true });
        this.registry.remove(_filePath);
        this.store.forget(registeredMap.id);
    }

    async moveMap(_oldPath, _newPath)
    {
        const registeredMap = this.registry.findByPath(_oldPath);
        if (!registeredMap)
            return;
        const oldMapResourcePath = this.registry.getResourcePath(registeredMap.id);
        this.registry.updatePath(_oldPath, _newPath);
        const newMapResourcePath = this.registry.getResourcePath(registeredMap.id);
        if (!oldMapResourcePath || !newMapResourcePath || oldMapResourcePath === newMapResourcePath)
            return;
        try {
            await fs.cp(oldMapResourcePath, newMapResourcePath, { recursive: true });
            await fs.rm(oldMapResourcePath, { recursive: true, force: true });
        } catch (e) {
            // Keep the registry in sync with what is actually on disk: otherwise the
            // map would point at a resource folder that was never created and lose
            // its image/fog/objects until the next restart.
            this.registry.updatePath(_newPath, _oldPath);
            throw e;
        }
    }

    // ── Map store (on-disk persistence) ───────────────────────────────────────

    addMap(_folder, _fileName, _id) { return this.store.addMap(_folder, _fileName, _id); }
    duplicateMap(_sourceId, _newFilePath) { return this.store.duplicateMap(_sourceId, _newFilePath); }
    addFileToMap(_mapId, _type, _filename, _data) { return this.store.addFileToMap(_mapId, _type, _filename, _data); }
    getMapDefinitionObject(_mapId) { return this.store.getMapDefinitionObject(_mapId); }
    getMapImage(_mapId) { return this.store.getMapImage(_mapId); }
    getMapImageFile(_mapId) { return this.store.getMapImageFile(_mapId); }
    getMapImageMtime(_mapId) { return this.store.getMapImageMtime(_mapId); }
    saveMapThumbnail(_mapId, _data) { return this.store.saveMapThumbnail(_mapId, _data); }
    getMapThumbnail(_mapId) { return this.store.getMapThumbnail(_mapId); }
    getMapThumbnailMtime(_mapId) { return this.store.getMapThumbnailMtime(_mapId); }
    getMapObjects(_mapId) { return this.store.getMapObjects(_mapId); }
    getMapObjectsForPlayers(_mapId) { return this.store.getMapObjectsForPlayers(_mapId); }
    saveMapObjects(_mapId, _data, _liveView = true) { return this.store.saveMapObjects(_mapId, _data, _liveView); }
    getMapFog(_mapId) { return this.store.getMapFog(_mapId); }
    saveMapFog(_mapId, _data, _liveView = true) { return this.store.saveMapFog(_mapId, _data, _liveView); }

    // ── Server lifecycle / settings ───────────────────────────────────────────

    setPortRange(_start, _end)
    {
        this.portRange = { start: _start, end: _end };
    }

    setBindHost(_host)
    {
        this.bindHost = _host || DEFAULT_BIND_HOST;
    }

    async init()
    {
        this.httpServer = new HttpServer(
            this,
            wwwAssets,
            this.vaultPath,
            this.portRange,
            this.bindHost,
        );
        await this.httpServer.run();
    }

    // Note: listeners are intentionally kept — restartServer() calls destroy()
    // followed by init() on the same instance, so subscriptions must survive.
    async destroy()
    {
        const httpServer = this.httpServer;
        this.httpServer = null;
        await httpServer?.close();
    }
}
