import { EventEmitter } from '../shared/event-emitter';
import { joinPath } from '../shared/vault-fs';
import type { VaultFs } from '../shared/vault-fs';
import { HttpServer } from './http-server';
import { DEFAULT_PORT_RANGE, DEFAULT_BIND_HOST } from '../shared/constants';
import type { PortRange } from '../shared/constants';
import { MapRegistry } from './map-registry';
import type { RegisteredMap } from './map-registry';
import { MapStore } from './map-store';
import type { FogData, MapDefinition, MapObjects } from './map-store';
import { ShareController } from './share-controller';
import type { ActiveOverlay, OverlayAsset, ShareInfo } from './share-controller';
import { BUILTIN_PIN_SHAPES } from 'mapviewer-pin-shapes';
import type { PinDefinition } from '../main';
import wwwAssets from 'www-assets';

// Re-exported for backwards compatibility; the canonical definition now lives in
// ./shared/constants.ts and is shared with the http server.
export { DEFAULT_PORT_RANGE } from '../shared/constants';

/** A pin as served to player pages: built-ins carry inline SVG, uploads a URL. */
export interface ServedPinShape
{
    id: string;
    name: string;
    nameKey?: string;
    aspect?: number;
    svg?: string;
    src?: string;
    builtin?: boolean;
}

type ServerPinDefinition = PinDefinition & { svg?: string };

interface LiveCameraState
{
    active?: boolean;
    x?: number;
    y?: number;
    zoom?: number;
    [key: string]: unknown;
}

/**
 * Facade wiring together the four collaborators that make up the Cow Shadow Atlas server:
 *
 *  - {@link MapRegistry}    – which maps exist and where their files / resources live
 *  - {@link MapStore}       – reading & writing every per-map artefact in the vault
 *  - {@link ShareController} – active-map selection + all websocket broadcasts
 *  - {@link HttpServer} – the actual http + ws server serving players
 *
 * The Obsidian plugin and the http layer talk to this single object; it owns only
 * the cross-cutting state (label data, port range, bind host, the http server
 * instance) and delegates everything else.
 */
export class Server extends EventEmitter
{
    private httpServer: HttpServer | null = null;

    // UI language ('de' | 'en') pushed to player pages so they match the
    // plugin's configured/auto-detected Obsidian language. Updated via
    // setViewerLanguage() from the plugin.
    private viewerLanguage: 'de' | 'en' = 'en';

    // The plugin's Settings.pinShapes list (built-ins by id + custom
    // uploads with a `file` name), pushed from the plugin via
    // setPinShapes(). `pinsRev` is bumped on every change so player pages
    // can cheaply detect a stale /pins list without re-fetching on every
    // config message.
    private pinShapes: ServerPinDefinition[] = [];
    private pinsRev = 0;

    // Latest Live Pan & Zoom state per map (mapId -> { active, x, y, zoom }).
    // Remembered so a player that loads/joins after the DM enabled the sync
    // still gets locked + snapped to the DM's view on connect.
    private readonly liveCameraByMap: Record<string, LiveCameraState> = {};

    // Configurable port range + bind host used when (re)binding the local
    // server. Set via setPortRange()/setBindHost() (e.g. from the plugin
    // settings) before calling init().
    private portRange: PortRange = { ...DEFAULT_PORT_RANGE };
    private bindHost: string = DEFAULT_BIND_HOST;

    private readonly registry = new MapRegistry();
    private readonly share: ShareController;
    private readonly store: MapStore;

    /**
     * @param rootPath vault-relative plugin folder (holds the uploaded pin icons)
     * @param vfs vault-scoped file access
     */
    constructor(
        private readonly rootPath: string,
        private readonly vfs: VaultFs,
        public labelData: Record<string, unknown> = {},
    )
    {
        super();

        this.share = new ShareController(
            () => this.httpServer,
            (event, data) => this.emit(event, data),
            () => this.portRange,
            () => this.bindHost,
        );
        this.store = new MapStore(
            this.registry,
            vfs,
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
    setViewerLanguage(_lang: string): void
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
    setPinShapes(_defs: ServerPinDefinition[]): void
    {
        this.pinShapes = Array.isArray(_defs) ? _defs : [];
        this.pinsRev++;
        this.httpServer?.sendDataToClients(this.buildSocketResponseObject_Config());
    }

    /** Resolve the current pin list into the client-facing shape (inline SVG for built-ins and tinted custom SVGs, a `/pins/<id>` URL for other custom uploads). */
    getPinShapes(): ServedPinShape[]
    {
        const shapes: ServedPinShape[] = [];
        for (const pin of this.pinShapes) {
            if (pin.builtin) {
                const builtin = BUILTIN_PIN_SHAPES[pin.id];
                if (!builtin) continue;
                shapes.push({ id: pin.id, name: builtin.name, nameKey: builtin.nameKey, aspect: builtin.aspect, svg: builtin.svg, builtin: true });
                continue;
            }
            if (pin.svg) {
                shapes.push({ id: pin.id, name: pin.name, aspect: pin.aspect, svg: pin.svg });
                continue;
            }
            shapes.push({ id: pin.id, name: pin.name, aspect: pin.aspect, src: `/pins/${pin.id}` });
        }
        return shapes;
    }

    /** Resolve a custom pin's vault-relative file path by id, or null if unknown/built-in/served as inline SVG. */
    getPinFilePath(_id: string): string | null
    {
        const pin = this.pinShapes.find((p) => p.id === _id && !p.builtin && p.file);
        // SVG uploads are served as a tinted inline template (see setPinShapes/getPinShapes),
        // never as the raw file — serving arbitrary user SVG same-origin would be an XSS vector.
        if (!pin?.file || pin.mimeType === 'image/svg+xml') return null;
        return joinPath(this.rootPath, 'pins', pin.file);
    }

    // ── Share / broadcast ─────────────────────────────────────────────────────

    setActiveMap(_mapId: string, _target = 'default') { this.share.setActiveMap(_mapId, _target); }
    setCampaignScreenMap(_mapId: string) { this.share.setCampaignScreenMap(_mapId); }
    isMapShared(_mapId: string) { return this.share.isMapShared(_mapId); }
    broadcastCursor(_mapId: string, _data: Record<string, unknown>) { this.share.broadcastCursor(_mapId, _data); }
    broadcastObjectTransform(_mapId: string, _data: Record<string, unknown>) { this.share.broadcastObjectTransform(_mapId, _data); }
    broadcastVideoState(_mapId: string, _data: Record<string, unknown>) { this.share.broadcastVideoState(_mapId, _data); }
    broadcastCamera(_mapId: string, _data: LiveCameraState)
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
    forceMapUpdate(_mapId: string) { this.share.forceMapUpdate(_mapId); }
    getShareInfo(): ShareInfo { return this.share.getShareInfo(); }
    setActiveOverlay(_overlay: ActiveOverlay | null, _asset: { mimeType?: string; data?: ArrayBuffer } | null = null) { this.share.setActiveOverlay(_overlay, _asset); }
    clearActiveOverlay() { this.share.clearActiveOverlay(); }
    getOverlayAsset(_assetId: string): OverlayAsset | null { return this.share.getOverlayAsset(_assetId); }
    updateActiveOverlayState(_patch: Partial<ActiveOverlay>) { this.share.updateActiveOverlayState(_patch); }

    // ── Map registry ──────────────────────────────────────────────────────────

    registerMap(_id: string, _filePath: string) { return this.registry.register(_id, _filePath); }
    getRegisteredMapInformation(_mapId: string): RegisteredMap | null { return this.registry.findById(_mapId); }
    getRegisteredMapInformationByPath(_filePath: string): RegisteredMap | null { return this.registry.findByPath(_filePath); }
    updateRegisteredMapPath(_oldMapPath: string, _newMapPath: string) { this.registry.updatePath(_oldMapPath, _newMapPath); }
    getMapResourcePath(_mapId: string): string | null { return this.registry.getResourcePath(_mapId); }

    async deleteMap(_filePath: string): Promise<void>
    {
        const registeredMap = this.registry.findByPath(_filePath);
        if (!registeredMap)
            return;
        // Compute the resource path while the entry is still registered, then
        // remove the folder.
        const mapResourcePath = this.registry.getResourcePath(registeredMap.id);
        if (mapResourcePath)
            await this.vfs.removeDir(mapResourcePath);
        this.registry.remove(_filePath);
        this.store.forget(registeredMap.id);
    }

    async moveMap(_oldPath: string, _newPath: string): Promise<void>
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
            await this.vfs.copyDir(oldMapResourcePath, newMapResourcePath);
            await this.vfs.removeDir(oldMapResourcePath);
        } catch (e) {
            // Keep the registry in sync with what is actually on disk: otherwise the
            // map would point at a resource folder that was never created and lose
            // its image/fog/objects until the next restart.
            this.registry.updatePath(_newPath, _oldPath);
            throw e;
        }
    }

    // ── Map store (vault persistence) ─────────────────────────────────────────

    addMap(_folder: string, _fileName: string, _id?: string) { return this.store.addMap(_folder, _fileName, _id); }
    duplicateMap(_sourceId: string, _newFilePath: string) { return this.store.duplicateMap(_sourceId, _newFilePath); }
    addFileToMap(_mapId: string, _type: number, _filename: string, _data: ArrayBuffer[]) { return this.store.addFileToMap(_mapId, _type, _filename, _data); }
    getMapDefinitionObject(_mapId: string): Promise<MapDefinition | null> { return this.store.getMapDefinitionObject(_mapId); }
    getMapImage(_mapId: string) { return this.store.getMapImage(_mapId); }
    getMapImageFile(_mapId: string) { return this.store.getMapImageFile(_mapId); }
    getMapImageMtime(_mapId: string) { return this.store.getMapImageMtime(_mapId); }
    saveMapThumbnail(_mapId: string, _data: ArrayBuffer) { return this.store.saveMapThumbnail(_mapId, _data); }
    getMapThumbnail(_mapId: string) { return this.store.getMapThumbnail(_mapId); }
    getMapThumbnailMtime(_mapId: string) { return this.store.getMapThumbnailMtime(_mapId); }
    getMapObjects(_mapId: string) { return this.store.getMapObjects(_mapId); }
    getMapObjectsForPlayers(_mapId: string) { return this.store.getMapObjectsForPlayers(_mapId); }
    saveMapObjects(_mapId: string, _data: MapObjects, _liveView = true) { return this.store.saveMapObjects(_mapId, _data, _liveView); }
    getMapFog(_mapId: string) { return this.store.getMapFog(_mapId); }
    saveMapFog(_mapId: string, _data: FogData, _liveView = true) { return this.store.saveMapFog(_mapId, _data, _liveView); }

    // ── Server lifecycle / settings ───────────────────────────────────────────

    setPortRange(_start: number, _end: number): void
    {
        this.portRange = { start: _start, end: _end };
    }

    setBindHost(_host: string): void
    {
        this.bindHost = _host || DEFAULT_BIND_HOST;
    }

    async init(): Promise<void>
    {
        this.httpServer = new HttpServer(
            this,
            wwwAssets,
            this.vfs,
            this.portRange,
            this.bindHost,
        );
        await this.httpServer.run();
    }

    // Note: listeners are intentionally kept — restartServer() calls destroy()
    // followed by init() on the same instance, so subscriptions must survive.
    async destroy(): Promise<void>
    {
        const httpServer = this.httpServer;
        this.httpServer = null;
        await httpServer?.close();
    }
}
