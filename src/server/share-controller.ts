import * as os from "os";
import type { HttpServer } from './http-server';
import type { PortRange } from '../shared/constants';

export interface OverlayAsset
{
    mimeType: string;
    data: Buffer;
}

export interface ShareInfo
{
    ip: string;
    port: number;
    url: string;
}

/** JSON-serializable overlay payload pushed to player clients over the websocket. */
export interface ActiveOverlay
{
    overlayAssetId?: string;
    video?: Record<string, unknown>;
    [key: string]: unknown;
}

/**
 * Owns the "what is shared with whom" state and every websocket broadcast:
 * active-map selection, live cursor / object-transform forwarding, and map-data
 * change notifications. Kept free of disk I/O — it talks only to the http/ws
 * server (resolved lazily so it survives server restarts) and emits `mapShared`
 * through the injected emitter.
 */
export class ShareController
{
    // TODO: @@@ Make enum for target (target will be set in client)
    private readonly activeSharedMaps: Record<string, string> = { default: '' };
    // Map shown on the 'default' target whenever nothing is actively shared there.
    private campaignScreenMapId = '';
    private activeOverlay: ActiveOverlay | null = null;
    // Binary payloads (image/video) addressed by overlayAssetId and served via HTTP.
    private readonly overlayAssets = new Map<string, OverlayAsset>();
    private transformSeq = 0;
    private videoSeq = 0;

    constructor(
        // Resolve the current http server lazily: it is (re)created on every
        // init()/restart, so a captured reference would go stale.
        private readonly getHttpServer: () => HttpServer | null,
        private readonly emit: (_event: string, _data: unknown) => void,
        private readonly getPortRange: () => PortRange,
        private readonly getBindHost: () => string,
    ) {}

    buildActiveMapsResponse(): { activeMaps: Record<string, string> }
    {
        return { activeMaps: this.getEffectiveMaps() };
    }

    /** Active maps per target, with the campaign screen filling an empty 'default'. */
    private getEffectiveMaps(): Record<string, string>
    {
        return { ...this.activeSharedMaps, default: this.activeSharedMaps.default || this.campaignScreenMapId };
    }

    /** Set (or clear with '') the campaign screen map and push the change to players. */
    setCampaignScreenMap(_mapId: string): void
    {
        this.campaignScreenMapId = _mapId;
        this.getHttpServer()?.sendDataToClients(this.buildActiveMapsResponse());
        this.emit('mapShared', { mapId: _mapId, target: 'default' });
    }

    buildActiveOverlayResponse(): { sharedOverlay: ActiveOverlay | null }
    {
        return { sharedOverlay: this.activeOverlay };
    }

    setActiveMap(_mapId: string, _target = 'default'): void
    {
        this.activeSharedMaps[_target] = _mapId;
        this.getHttpServer()?.sendDataToClients(this.buildActiveMapsResponse());
        this.emit('mapShared', { mapId: _mapId, target: _target });
    }

    /** Whether the given map is currently shown on any target (campaign screen included). */
    isMapShared(_mapId: string | null | undefined): boolean
    {
        return !!_mapId && Object.values(this.getEffectiveMaps()).includes(_mapId);
    }

    /**
     * Forward a live-cursor event from the DM to all connected player clients.
     * Only sends when the given map is currently shared so idle clients don't
     * receive cursor noise for maps they aren't viewing.
     */
    broadcastCursor(_mapId: string, _data: Record<string, unknown>): void
    {
        const httpServer = this.getHttpServer();
        if (this.isMapShared(_mapId) && httpServer) {
            httpServer.sendDataToClients({ cursor: { mapId: _mapId, ..._data } });
        }
    }

    /**
     * Forward a live object transform (id + position/rotation/size) from the DM to
     * all connected player clients while an object is being dragged/resized/rotated.
     * Sends only the changed object's delta (not the whole objects.json) and only
     * when the map is currently shared, so it stays lightweight.
     */
    broadcastObjectTransform(_mapId: string, _data: Record<string, unknown>): void
    {
        const httpServer = this.getHttpServer();
        if (this.isMapShared(_mapId) && httpServer) {
            // Assign the sequence number here so it stays globally monotonic across
            // view rebuilds and map switches. A per-view counter resets to 0 when the
            // DM reopens a map, which made players discard every new (lower-seq) update
            // as stale and silently broke live movement. Math.max(Date.now(), prev+1)
            // is restart-safe (wall clock) and strictly increasing even for
            // same-millisecond calls.
            this.transformSeq = Math.max(Date.now(), this.transformSeq + 1);
            httpServer.sendDataToClients({ objectTransform: { mapId: _mapId, ..._data, seq: this.transformSeq } });
        }
    }

    /**
     * Forward a video object's live playback state (play/pause/seek/loop) from the
     * DM to all connected player clients. Sent on control clicks and via a short
     * periodic resync so players stay in sync; only while the map is shared. Uses
     * a globally monotonic sequence number (like object transforms) so players
     * can discard stale/out-of-order updates.
     */
    broadcastVideoState(_mapId: string, _data: Record<string, unknown>): void
    {
        const httpServer = this.getHttpServer();
        if (this.isMapShared(_mapId) && httpServer) {
            this.videoSeq = Math.max(Date.now(), this.videoSeq + 1);
            httpServer.sendDataToClients({ videoState: { mapId: _mapId, ..._data, seq: this.videoSeq } });
        }
    }

    /**
     * Forward a live camera (pan + zoom) sync from the DM to all connected
     * player clients. Used by the "Live Pan & Zoom" feature: while active the DM
     * steers each player's viewport. `_data.active` toggles following on/off so
     * players can save/restore their own camera around a live session. Only sent
     * while the map is shared.
     */
    broadcastCamera(_mapId: string, _data: Record<string, unknown>): void
    {
        const httpServer = this.getHttpServer();
        if (this.isMapShared(_mapId) && httpServer) {
            httpServer.sendDataToClients({ camera: { mapId: _mapId, ..._data } });
        }
    }

    /**
     * Broadcast a lightweight 'mapUpdated' message over the websocket to all
     * connected player clients, but only when the map is currently shared.
     * Clients use this to re-fetch fog + object data without a full page reload.
     */
    notifyMapDataChanged(_mapId: string): void
    {
        const httpServer = this.getHttpServer();
        if (this.isMapShared(_mapId) && httpServer) {
            httpServer.sendDataToClients({ mapUpdated: { mapId: _mapId } });
        }
    }

    forceMapUpdate(_mapId: string): void
    {
        this.notifyMapDataChanged(_mapId);
    }

    /**
     * Share a non-map overlay (html/image/video) to every player.
     * `_overlay` is JSON-serializable and sent over websocket.
     * `_asset` is optional binary media payload (for image/video overlays).
     */
    setActiveOverlay(_overlay: ActiveOverlay | null, _asset: { mimeType?: string; data?: ArrayBuffer } | null = null): void
    {
        // Keep only the currently shared asset in memory.
        this.overlayAssets.clear();
        if (_asset && _overlay?.overlayAssetId) {
            this.overlayAssets.set(_overlay.overlayAssetId, {
                mimeType: _asset.mimeType || 'application/octet-stream',
                data: Buffer.from(_asset.data ?? new ArrayBuffer(0)),
            });
        }
        this.activeOverlay = _overlay || null;
        this.getHttpServer()?.sendDataToClients(this.buildActiveOverlayResponse());
    }

    /** Stop sharing the current overlay with players. */
    clearActiveOverlay(): void
    {
        this.overlayAssets.clear();
        this.activeOverlay = null;
        this.getHttpServer()?.sendDataToClients(this.buildActiveOverlayResponse());
    }

    /** Return a shared overlay asset (binary + mime) by id for HTTP serving. */
    getOverlayAsset(_assetId: string): OverlayAsset | null
    {
        return this.overlayAssets.get(_assetId) ?? null;
    }

    /** Update just the active overlay's playback state and rebroadcast it. */
    updateActiveOverlayState(_patch: Partial<ActiveOverlay>): void
    {
        if (!this.activeOverlay) return;
        const merged: ActiveOverlay = { ...this.activeOverlay, ..._patch };
        if (this.activeOverlay.video && _patch.video) {
            merged.video = { ...this.activeOverlay.video, ..._patch.video };
        }
        this.activeOverlay = merged;
        this.getHttpServer()?.sendDataToClients(this.buildActiveOverlayResponse());
    }

    /**
     * Return the address players use to reach the shared map: the host machine's
     * LAN IPv4 address (falls back to 'localhost') and the HTTP server port.
     */
    getShareInfo(): ShareInfo
    {
        const httpServer = this.getHttpServer();
        const portRange = this.getPortRange();
        const port = httpServer?.port ?? portRange?.start ?? 8000;
        // When the server is bound to localhost only, the LAN IP is unreachable —
        // report 'localhost' so the displayed address is actually usable.
        const bindHost = this.getBindHost();
        const localOnly = bindHost === '127.0.0.1' || bindHost === 'localhost';
        const ip = localOnly ? 'localhost' : this.getLanAddress();
        return { ip, port, url: `http://${ip}:${port}` };
    }

    private getLanAddress(): string
    {
        try {
            const nets = os.networkInterfaces();
            for (const name of Object.keys(nets)) {
                for (const net of nets[name] ?? []) {
                    // Node <18 reports the family as a string, newer versions as a number.
                    const family = net.family as string | number;
                    const isIPv4 = family === 'IPv4' || family === 4;
                    if (isIPv4 && !net.internal) {
                        return net.address;
                    }
                }
            }
        } catch { /* ignore — fall back to localhost */ }
        return 'localhost';
    }
}
