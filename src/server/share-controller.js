'use strict'

import * as os from "os";

/**
 * Owns the "what is shared with whom" state and every websocket broadcast:
 * active-map selection, live cursor / object-transform forwarding, and map-data
 * change notifications. Kept free of disk I/O — it talks only to the http/ws
 * server (resolved lazily so it survives server restarts) and emits `mapShared`
 * through the injected emitter.
 */
export class ShareController
{
    constructor(_getHttpServer, _emit, _getPortRange, _getBindHost)
    {
        // Resolve the current http server lazily: it is (re)created on every
        // init()/restart, so a captured reference would go stale.
        this.getHttpServer = _getHttpServer;
        this.emit = _emit;
        this.getPortRange = _getPortRange;
        this.getBindHost = _getBindHost;

        // TODO: @@@ Make enum for target (target will be set in client)
        this.activeSharedMaps = {};
        this.activeSharedMaps['default'] = '';
        // Current non-map overlay shared to players (markdown/image/video/etc).
        this.activeOverlay = null;
        // Binary payloads (image/video) addressed by overlayAssetId and served via HTTP.
        this.overlayAssets = new Map();
    }

    buildActiveMapsResponse()
    {
        return {
            activeMaps: this.activeSharedMaps
        };
    }

    buildActiveOverlayResponse()
    {
        return {
            sharedOverlay: this.activeOverlay
        };
    }

    setActiveMap(_mapId, _target = 'default')
    {
        this.activeSharedMaps[_target] = _mapId;
        this.getHttpServer()?.sendDataToClients(this.buildActiveMapsResponse());
        this.emit('mapShared', { mapId: _mapId, target: _target });
    }

    /** Whether the given map is currently shared to any target. */
    isMapShared(_mapId)
    {
        return !!_mapId && Object.values(this.activeSharedMaps).includes(_mapId);
    }

    /**
     * Forward a live-cursor event from the DM to all connected player clients.
     * Only sends when the given map is currently shared so idle clients don't
     * receive cursor noise for maps they aren't viewing.
     */
    broadcastCursor(_mapId, _data)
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
    broadcastObjectTransform(_mapId, _data)
    {
        const httpServer = this.getHttpServer();
        if (this.isMapShared(_mapId) && httpServer) {
            // Assign the sequence number here so it stays globally monotonic across
            // view rebuilds and map switches. A per-view counter resets to 0 when the
            // DM reopens a map, which made players discard every new (lower-seq) update
            // as stale and silently broke live movement. Math.max(Date.now(), prev+1)
            // is restart-safe (wall clock) and strictly increasing even for
            // same-millisecond calls.
            this._transformSeq = Math.max(Date.now(), (this._transformSeq || 0) + 1);
            httpServer.sendDataToClients({ objectTransform: { mapId: _mapId, ..._data, seq: this._transformSeq } });
        }
    }

    /**
     * Forward a video object's live playback state (play/pause/seek/loop) from the
     * DM to all connected player clients. Sent on control clicks and via a short
     * periodic resync so players stay in sync; only while the map is shared. Uses
     * a globally monotonic sequence number (like object transforms) so players
     * can discard stale/out-of-order updates.
     */
    broadcastVideoState(_mapId, _data)
    {
        const httpServer = this.getHttpServer();
        if (this.isMapShared(_mapId) && httpServer) {
            this._videoSeq = Math.max(Date.now(), (this._videoSeq || 0) + 1);
            httpServer.sendDataToClients({ videoState: { mapId: _mapId, ..._data, seq: this._videoSeq } });
        }
    }

    /**
     * Forward a live camera (pan + zoom) sync from the DM to all connected
     * player clients. Used by the "Live Pan & Zoom" feature: while active the DM
     * steers each player's viewport. `_data.active` toggles following on/off so
     * players can save/restore their own camera around a live session. Only sent
     * while the map is shared.
     */
    broadcastCamera(_mapId, _data)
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
    notifyMapDataChanged(_mapId)
    {
        const httpServer = this.getHttpServer();
        if (this.isMapShared(_mapId) && httpServer) {
            httpServer.sendDataToClients({ mapUpdated: { mapId: _mapId } });
        }
    }
    forceMapUpdate(_mapId)
    {
        this.notifyMapDataChanged(_mapId);
    }

    /**
     * Share a non-map overlay (html/image/video) to every player.
     * `_overlay` is JSON-serializable and sent over websocket.
     * `_asset` is optional binary media payload (for image/video overlays).
     */
    setActiveOverlay(_overlay, _asset = null)
    {
        // Keep only the currently shared asset in memory.
        this.overlayAssets.clear();
        if (_asset && _overlay?.overlayAssetId) {
            this.overlayAssets.set(_overlay.overlayAssetId, {
                mimeType: _asset.mimeType || 'application/octet-stream',
                data: Buffer.from(_asset.data || []),
            });
        }
        this.activeOverlay = _overlay || null;
        this.getHttpServer()?.sendDataToClients(this.buildActiveOverlayResponse());
    }

    /** Stop sharing the current overlay with players. */
    clearActiveOverlay()
    {
        this.overlayAssets.clear();
        this.activeOverlay = null;
        this.getHttpServer()?.sendDataToClients(this.buildActiveOverlayResponse());
    }

    /** Return a shared overlay asset (binary + mime) by id for HTTP serving. */
    getOverlayAsset(_assetId)
    {
        return this.overlayAssets.get(_assetId) || null;
    }

    /** Update just the active overlay's playback state and rebroadcast it. */
    updateActiveOverlayState(_patch)
    {
        if (!this.activeOverlay) return;
        const merged = { ...this.activeOverlay, ..._patch };
        if (this.activeOverlay.video && _patch?.video) {
            merged.video = { ...this.activeOverlay.video, ..._patch.video };
        }
        this.activeOverlay = merged;
        this.getHttpServer()?.sendDataToClients(this.buildActiveOverlayResponse());
    }

    /**
     * Return the address players use to reach the shared map: the host machine's
     * LAN IPv4 address (falls back to 'localhost') and the HTTP server port.
     */
    getShareInfo()
    {
        const httpServer = this.getHttpServer();
        const portRange = this.getPortRange();
        const port = httpServer?.port ?? portRange?.start ?? 8000;
        // When the server is bound to localhost only, the LAN IP is unreachable —
        // report 'localhost' so the displayed address is actually usable.
        const bindHost = this.getBindHost();
        const localOnly = bindHost === '127.0.0.1' || bindHost === 'localhost';
        const ip = localOnly ? 'localhost' : this._getLanAddress();
        return { ip, port, url: `http://${ip}:${port}` };
    }

    _getLanAddress()
    {
        try {
            const nets = os.networkInterfaces();
            for (const name of Object.keys(nets)) {
                for (const net of nets[name] || []) {
                    const isIPv4 = net.family === 'IPv4' || net.family === 4;
                    if (isIPv4 && !net.internal) {
                        return net.address;
                    }
                }
            }
        } catch { /* ignore — fall back to localhost */ }
        return 'localhost';
    }
}
