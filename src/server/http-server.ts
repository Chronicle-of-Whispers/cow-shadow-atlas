/******************************************************************************************************
* Copyright         : 2024 ChriD
* Description       : A static http server and websocket server to serve data for the client views.
*                     It uses node's standard http module and the ws module for websockets. Every file
*                     it serves is read through the vault adapter, never through node's fs.
* Revision History  :
* Date				Author    		Comments
* -----------------------------------------------------------------------------------------------------
* 17/01/2025		ChriD		    Created
*
/*****************************************************************************************************/

import http from 'http';
import type { IncomingMessage, ServerResponse } from 'http';
import { WebSocketServer } from 'ws';
import { mimeTypeForExtension } from '../shared/mime';
import { normalizeVaultPath, joinPath, baseName, extName } from '../shared/vault-fs';
import type { VaultFs, VaultFileStats } from '../shared/vault-fs';
import { DEFAULT_PORT_RANGE, DEFAULT_BIND_HOST } from '../shared/constants';
import type { PortRange } from '../shared/constants';
import type { Server } from './server';

interface CachedFile
{
    mtimeMs: number;
    size: number;
    data: Buffer;
}

type ByteRange = { start: number; end: number };

export class HttpServer extends EventTarget
{
    private readonly vfs: VaultFs;
    // The player page (index.html + its bundle), inlined into main.js at build
    // time and served from memory, keyed by file name.
    private readonly staticAssets: Record<string, string>;
    // The configurable port range to try when binding. We start at `start` and
    // walk up to `end` (inclusive) until we find a free port. `port` holds the
    // port we actually bound to once `run()` resolves.
    private readonly portRange: PortRange;
    port: number;
    // Network interface to bind to ('0.0.0.0' = LAN, '127.0.0.1' = local only).
    private readonly bindHost: string;
    private httpServer: http.Server | null = null;
    private webSocketServer: WebSocketServer | null = null;

    // Small in-memory read cache for served files (map images, fog.bin,
    // objects.json). Entries are validated against the file's
    // mtime+size on every request, so they self-invalidate when a file changes
    // and there's no need to hook save paths. Bounded by a byte budget to keep
    // memory in check.
    private readonly fileCache = new Map<string, CachedFile>();
    private fileCacheBytes = 0;
    private readonly fileCacheMaxBytes = 64 * 1024 * 1024;   // 64 MB total budget
    private readonly fileCacheMaxEntryBytes = 16 * 1024 * 1024; // don't cache single files > 16 MB

    // Single slot for the most recently served file that is too large for the
    // shared cache (e.g. a video map background). The vault adapter has no
    // partial-read API, so every Range request has to read the whole file —
    // without this slot each <video> seek would re-read hundreds of MB.
    private largeFile: (CachedFile & { key: string }) | null = null;

    constructor(
        private readonly serverApp: Server,
        _staticAssets: Record<string, string>,
        _vaultFs: VaultFs,
        _portRange: PortRange = DEFAULT_PORT_RANGE,
        _bindHost: string = DEFAULT_BIND_HOST,
    )
    {
        super();

        this.vfs = _vaultFs;
        this.staticAssets = _staticAssets || {};
        this.portRange = _portRange;
        this.port = _portRange.start;
        this.bindHost = _bindHost || DEFAULT_BIND_HOST;
    }

    getMimeTypeFromFileExtension(_fileExtension: string): string
    {
        return mimeTypeForExtension(_fileExtension);
    }

    async close(): Promise<void>
    {
        // Guard against double-close / close-before-run: after EADDRINUSE these may
        // be null or already closed, and calling .close() on them would throw.
        const webSocketServer = this.webSocketServer;
        const httpServer = this.httpServer;
        this.webSocketServer = null;
        this.httpServer = null;

        // Terminate open websocket connections first. They keep the underlying TCP
        // sockets — and therefore the listening port — alive, so a restart would
        // silently fall through to the next port in the range instead of re-binding
        // the same one.
        if (webSocketServer)
        {
            for (const client of webSocketServer.clients)
            {
                try { client.terminate(); } catch { /* ignore */ }
            }
            await new Promise<void>((resolve) => {
                try { webSocketServer.close(() => resolve()); }
                catch { resolve(); }
            });
        }

        if (httpServer)
        {
            // Drop keep-alive connections, otherwise close() waits for them to time out.
            try { httpServer.closeAllConnections(); } catch { /* ignore */ }
            await new Promise<void>((resolve) => {
                try
                {
                    if (!httpServer.listening) { resolve(); return; }
                    httpServer.close(() => resolve());
                }
                catch { resolve(); }
            });
        }

        this.fileCache.clear();
        this.fileCacheBytes = 0;
        this.largeFile = null;
    }

    /**
     * Safely resolve a (possibly URL-encoded) relative request path against a base
     * folder and guarantee the result stays inside that folder. Decoding happens
     * here, BEFORE resolution, so encoded traversal sequences (e.g. %2e%2e) cannot
     * slip past normalization and escape the folder. Returns a vault-relative path,
     * or null if the path is malformed or would escape the base.
     */
    private resolveWithinBase(_baseDir: string, _relativePath: string): string | null
    {
        let decoded: string;
        try { decoded = decodeURIComponent(_relativePath); }
        catch { return null; }
        if (decoded.includes('\0')) return null;

        const segments: string[] = [];
        for (const segment of normalizeVaultPath(decoded).split('/'))
        {
            if (segment === '' || segment === '.') continue;
            // Any '..' that is not consumed by a preceding segment would leave the base.
            if (segment === '..')
            {
                if (segments.pop() === undefined) return null;
                continue;
            }
            segments.push(segment);
        }
        if (segments.length === 0) return null;
        return joinPath(_baseDir, segments.join('/'));
    }

    /**
     * Create a fresh http + websocket server pair and wire up the connection
     * handlers. We (re)create the servers for every bind attempt: once an
     * http.Server has emitted EADDRINUSE its handle is in a half-closed state and
     * calling listen() again on it does not reliably re-bind (especially with a
     * WebSocketServer attached), which is what made the auto port-fallback fail
     * when a second vault was opened. Building a clean pair per attempt avoids
     * that entirely.
     */
    private createServers(): void
    {
        const httpServer = http.createServer((_req, _res) => {
            // handleRequest is async: without this catch a rejection would become an
            // unhandled promise rejection AND leave the request hanging until the
            // client times out.
            void Promise.resolve()
                .then(() => this.handleRequest(_req, _res))
                .catch((e: unknown) => {
                    console.error('Shadow Atlas: request failed:', e);
                    try
                    {
                        if (!_res.headersSent) _res.statusCode = 500;
                        if (!_res.writableEnded) _res.end('Internal server error');
                    }
                    catch { /* connection already gone */ }
                });
        });
        this.httpServer = httpServer;

        const webSocketServer = new WebSocketServer({
            server: httpServer,
            // Players never send anything; without a limit any LAN client could make
            // the server buffer up to ws's 100 MB default per message.
            maxPayload: 64 * 1024,
        });
        this.webSocketServer = webSocketServer;

        // IMPORTANT: ws re-emits the underlying http server's 'error' event onto the
        // WebSocketServer instance (and it registers that listener here, before our
        // own http 'error' handler in run()). Without an 'error' listener on the
        // WebSocketServer, an EADDRINUSE during listen() becomes an unhandled 'error'
        // event that throws synchronously — which previously aborted the whole port
        // fallback. We swallow it here; the actual retry is driven by the http
        // server's 'error' handler in run().
        webSocketServer.on('error', () => { /* logged by the http error handler if fatal */ });

        webSocketServer.on('connection', (_socket) => {
            // ws emits socket-level errors (client reset, broken pipe) on the socket
            // itself. Without a listener Node turns them into a thrown exception in
            // the Obsidian process — triggerable by any device on the LAN.
            _socket.on('error', () => { /* client dropped — nothing to recover */ });

            const send = (_message: unknown) => {
                if (_socket.readyState !== _socket.OPEN) return;
                try { _socket.send(JSON.stringify(_message)); }
                catch { /* client went away mid-send */ }
            };

            send(this.serverApp.buildSocketResponseObject_ActiveMaps());
            send(this.serverApp.buildSocketResponseObject_AvailableMaps());
            send(this.serverApp.buildSocketResponseObject_Config());
            send(this.serverApp.buildSocketResponseObject_SharedOverlay());
            // Replay any in-progress Live Pan & Zoom session so a late-joining
            // player locks + snaps to the DM's view immediately.
            for (const msg of this.serverApp.buildSocketResponseObjects_LiveCameras()) {
                send(msg);
            }
        });
    }

    run(): Promise<number>
    {
        // Try to bind to a free port within the configured range. If the current
        // candidate is already in use (EADDRINUSE) we advance to the next port and
        // retry, up to `portRange.end`. Resolves with the port we successfully bound
        // to so callers can surface it (e.g. in the share-info badge / settings).
        const startPort = Number(this.portRange.start);
        const endPort = Number(this.portRange.end);

        return new Promise<number>((resolve, reject) => {
            let currentPort = isNaN(startPort) ? 8000 : startPort;
            const lastPort = isNaN(endPort) ? currentPort : endPort;

            const tryListen = () => {
                // Build a clean server pair for this attempt. Any previous failed
                // server is discarded (its handle is unusable after EADDRINUSE).
                this.createServers();
                const httpServer = this.httpServer;
                const webSocketServer = this.webSocketServer;
                if (!httpServer) { reject(new Error('http server could not be created')); return; }

                const onError = (e: NodeJS.ErrnoException) => {
                    httpServer.removeListener('listening', onListening);
                    // Tear down the failed server so it doesn't linger / leak.
                    try { webSocketServer?.close(); } catch { /* ignore */ }
                    try { httpServer.close(); } catch { /* ignore */ }

                    if (e?.code === 'EADDRINUSE' && currentPort < lastPort) {
                        currentPort++;
                        setImmediate(tryListen);
                        return;
                    }
                    console.error('Shadow Atlas: failed to start the local HTTP server:', e);
                    reject(e instanceof Error ? e : new Error(String(e)));
                };

                const onListening = () => {
                    this.port = currentPort;
                    httpServer.removeListener('error', onError);
                    resolve(currentPort);
                };

                httpServer.once('error', onError);
                httpServer.once('listening', onListening);

                // Bind to the configured host. '0.0.0.0' makes the server reachable
                // from other devices on the LAN (using the host machine's IPv4
                // address); '127.0.0.1' restricts it to this machine. Note: an
                // explicit IPv4 host is used on purpose — without one Node binds to
                // the IPv6 wildcard '::', which on some Windows setups is not
                // dual-stacked and therefore unreachable via the IPv4 LAN address.
                httpServer.listen(currentPort, this.bindHost);
            };

            tryListen();
        });
    }

    sendDataToClients(_data: unknown): void
    {
        if (!this.webSocketServer) return;
        const payload = JSON.stringify(_data);
        this.webSocketServer.clients.forEach((client) => {
            // Only send to open sockets and never let a single dead client throw an
            // uncaught error that aborts the broadcast to the rest.
            if (client.readyState !== client.OPEN) return;
            try { client.send(payload); }
            catch { /* client went away mid-send — ignore */ }
        });
    }

    /**
     * Player pages may only read maps the DM is currently sharing. Registration
     * alone must not grant access: otherwise anyone on the LAN could pull every
     * map of the vault (definition, image, fog, objects) by guessing its id.
     */
    private isMapAccessible(_mapId: string): boolean
    {
        if (!_mapId) return false;
        if (!this.serverApp.getRegisteredMapInformation(_mapId)) return false;
        return this.serverApp.isMapShared(_mapId);
    }

    async handleRequest(_req: IncomingMessage, _res: ServerResponse): Promise<void>
    {
        // A request-line target is always relative; the base is only needed to satisfy URL().
        const requestUrl = new URL(_req.url ?? '/', 'http://localhost');
        // Vault-style normalization: '/' separators, no leading/trailing slash. Any
        // remaining '..' segment is rejected by resolveWithinBase() below.
        const sanitizePath = normalizeVaultPath(requestUrl.pathname);
        const pathArray = sanitizePath.split('/');
        const basePath = pathArray[0];

        // the server will return the content of the ".samap" file if we use a path like
        // "http://localhost:8000/definition/[mapid]"
        if (basePath === 'definition')
        {
            const mapId = pathArray[1];
            // check if we have a map with the given id, otherwise if no id was given, we return the
            // information of all registered maps
            if (mapId)
            {
                if (this.isMapAccessible(mapId))
                {
                    const mapDefinitionData = await this.serverApp.getMapDefinitionObject(mapId);
                    _res.setHeader('Content-type', this.getMimeTypeFromFileExtension('.json'));
                    _res.end(JSON.stringify(mapDefinitionData));
                }
                else
                {
                    this.handleRequestError(404, `Map with id '${mapId}' not found!`, _res);
                }
            }
            else
            {
                _res.setHeader('Content-type', this.getMimeTypeFromFileExtension('.json'));
                _res.end(JSON.stringify(this.serverApp.buildSocketResponseObject_AvailableMaps()));
            }
        }
        // resource path is here for getting all the resources like images, aso for the given map. It
        // looks like "http://localhost:8000/resources/[mapid]/[imagename].png" for the map image
        else if (basePath === 'resources')
        {
            const mapId = pathArray[1];
            if (mapId)
            {
                const mapResourcePath = this.serverApp.getMapResourcePath(mapId);
                if (this.isMapAccessible(mapId) && mapResourcePath)
                {
                    const resourceFile = pathArray.slice(2).join('/');
                    const resourceFilePath = this.resolveWithinBase(mapResourcePath, resourceFile);
                    if (!resourceFilePath)
                    {
                        this.handleRequestError(403, `Forbidden`, _res);
                        return;
                    }
                    // The object graph is never served raw: layers flagged
                    // "not visible for players" (and their objects) are stripped
                    // server-side so hidden content never reaches a player client.
                    if (baseName(resourceFilePath).toLowerCase() === 'objects.json')
                    {
                        const objects = await this.serverApp.getMapObjectsForPlayers(mapId);
                        if (!objects)
                        {
                            this.handleRequestError(404, `File not found!`, _res);
                            return;
                        }
                        _res.setHeader('Content-type', this.getMimeTypeFromFileExtension('.json'));
                        _res.setHeader('Cache-Control', 'no-store');
                        _res.end(JSON.stringify(objects));
                        return;
                    }
                    await this.handleRequestServeFile(resourceFilePath, _req, _res);
                }
                else
                {
                    this.handleRequestError(404, `Map with id '${mapId}' not found!`, _res);
                }
            }
            else
            {
                this.handleRequestError(404, `No map id given!`, _res);
            }
        }
        else if (basePath === 'overlay-assets')
        {
            const assetId = pathArray[1];
            if (!assetId) {
                this.handleRequestError(404, `No overlay asset id given!`, _res);
                return;
            }
            const asset = this.serverApp.getOverlayAsset(assetId);
            if (!asset?.data) {
                this.handleRequestError(404, `Overlay asset '${assetId}' not found!`, _res);
                return;
            }
            // Serve with HTTP Range support so the player's <video> can seek: a
            // seek issues a `Range:` request and expects a 206 partial response.
            // Without it the browser gets the whole file from byte 0 on every seek,
            // which resets playback to the start (the "stuck at the beginning" bug).
            this.handleRequestServeBuffer(asset.data, asset.mimeType || 'application/octet-stream', _req, _res);
        }
        // the pin icon set configured in the plugin's settings. With no id, returns
        // the JSON list (built-ins carry inline `svg`, custom uploads a `src` url
        // pointing back at this same route); with an id, serves that custom
        // upload's raw file.
        else if (basePath === 'pins')
        {
            const pinId = pathArray[1];
            if (!pinId)
            {
                _res.setHeader('Content-type', this.getMimeTypeFromFileExtension('.json'));
                _res.setHeader('Cache-Control', 'no-store');
                _res.end(JSON.stringify(this.serverApp.getPinShapes()));
                return;
            }
            const pinFilePath = this.serverApp.getPinFilePath(pinId);
            if (!pinFilePath)
            {
                this.handleRequestError(404, `Pin '${pinId}' not found!`, _res);
                return;
            }
            await this.handleRequestServeFile(pinFilePath, _req, _res);
        }
        // all other paths are handled as static requests and are answered from the
        // player page assets that were inlined into the plugin bundle at build time
        else
        {
            let assetName: string;
            try { assetName = decodeURIComponent(sanitizePath); }
            catch { this.handleRequestError(400, `Bad request`, _res); return; }

            assetName = assetName.replace(/[\\/]+/g, '/').replace(/^\/+/, '');
            if (assetName === '' || assetName.endsWith('/')) assetName += 'index.html';

            const asset = this.staticAssets[assetName];
            if (asset === undefined) { this.handleRequestError(404, `File not found!`, _res); return; }

            _res.setHeader('Content-type', this.getMimeTypeFromFileExtension(extName(assetName)));
            _res.setHeader('Cache-Control', 'no-cache');
            _res.end(asset);
        }
    }

    handleRequestError(_statusCode: number, _errorText: string, _res: ServerResponse): void
    {
        _res.statusCode = _statusCode || 404;
        _res.end(_errorText || `Error`);
    }

    /**
     * Serve an in-memory Buffer with HTTP Range support so <video>/<audio>
     * elements can seek (a seek sends a `Range:` header and expects a 206
     * partial response). Falls back to a normal 200 full-body response.
     */
    handleRequestServeBuffer(_buffer: Buffer, _contentType: string, _req: IncomingMessage, _res: ServerResponse): void
    {
        const total = _buffer.length;
        _res.setHeader('Content-Type', _contentType);
        _res.setHeader('Cache-Control', 'no-cache');
        _res.setHeader('Accept-Ranges', 'bytes');

        const range = this.parseRangeHeader(_req, total);
        if (range === 'invalid') {
            _res.statusCode = 416;
            _res.setHeader('Content-Range', `bytes */${total}`);
            _res.end();
            return;
        }
        if (range) {
            const chunk = _buffer.subarray(range.start, range.end + 1);
            _res.statusCode = 206;
            _res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${total}`);
            _res.setHeader('Content-Length', chunk.length);
            _res.end(chunk);
            return;
        }

        _res.statusCode = 200;
        _res.setHeader('Content-Length', total);
        _res.end(_buffer);
    }

    async handleRequestServeFile(_filePath: string, _req: IncomingMessage, _res: ServerResponse): Promise<void>
    {
        // NOTE: paths reaching here are vault-relative and already decoded and
        // validated by resolveWithinBase(); do not decode again (that previously
        // let encoded traversal sequences escape the served folder).
        // All vault access is async on purpose: a sync read would block the event
        // loop (and with it every websocket broadcast) for the duration of a
        // multi-MB map image read.
        const stat = await this.vfs.stat(_filePath);
        if (!stat)
        {
            _res.statusCode = 404;
            _res.end(`File not found!`);
            return;
        }

        if (stat.type === 'folder') {
            await this.handleRequestServeFile(joinPath(_filePath, 'index.html'), _req, _res);
            return;
        }

        // Caching: resources (map image, fog.bin, objects.json, shared scripts)
        // are served with validators so the browser keeps them in its cache and
        // only re-downloads when they actually change. 'no-cache' = keep cached
        // copy but always revalidate; the ETag/Last-Modified check below then
        // returns 304 (headers only) instead of re-sending multi-MB bodies on
        // every map reload / player reconnect.
        const ext = extName(_filePath);
        const eTag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
        _res.setHeader('ETag', eTag);
        _res.setHeader('Last-Modified', new Date(stat.mtimeMs).toUTCString());
        _res.setHeader('Cache-Control', 'no-cache');

        const ifNoneMatch = _req.headers['if-none-match'];
        const ifModifiedSince = _req.headers['if-modified-since'];
        // Prefer the (strong) ETag; fall back to If-Modified-Since (second
        // resolution, so compare against the floored mtime).
        const notModified = ifNoneMatch
            ? ifNoneMatch === eTag
            : (!!ifModifiedSince && new Date(ifModifiedSince).getTime() >= Math.floor(stat.mtimeMs / 1000) * 1000);
        if (notModified) {
            _res.statusCode = 304;
            _res.end();
            return;
        }

        // Byte ranges: a map background can be a video, and <video> seeking issues
        // a Range request. Without a 206 response the browser restarts the download
        // from byte 0 on every seek — and iOS Safari refuses to play at all.
        _res.setHeader('Accept-Ranges', 'bytes');
        const range = this.parseRangeHeader(_req, stat.size);
        if (range === 'invalid') {
            _res.statusCode = 416;
            _res.setHeader('Content-Range', `bytes */${stat.size}`);
            _res.end();
            return;
        }

        let data: Buffer;
        try
        {
            data = await this.readFile(_filePath, stat);
        }
        catch (e)
        {
            // Never echo the error to the client: it contains the path of the file
            // inside the user's vault.
            console.error('Shadow Atlas: failed to read a requested file:', e);
            _res.statusCode = 500;
            _res.end('Internal server error');
            return;
        }

        if (range) {
            const chunk = data.subarray(range.start, range.end + 1);
            _res.statusCode = 206;
            _res.setHeader('Content-Type', this.getMimeTypeFromFileExtension(ext));
            _res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`);
            _res.setHeader('Content-Length', chunk.length);
            _res.end(chunk);
            return;
        }

        _res.setHeader('Content-type', this.getMimeTypeFromFileExtension(ext));
        _res.end(data);
    }

    /**
     * Read a vault file, serving it from one of the two in-memory caches when it is
     * unchanged (mtime + size match). The vault adapter offers no partial read, so
     * a file always has to be read in full — hence the extra single slot for files
     * above the shared cache's per-entry limit.
     */
    private async readFile(_filePath: string, _stat: VaultFileStats): Promise<Buffer>
    {
        const cached = this.fileCache.get(_filePath);
        if (cached && cached.mtimeMs === _stat.mtimeMs && cached.size === _stat.size)
            return cached.data;

        const large = this.largeFile;
        if (large && large.key === _filePath && large.mtimeMs === _stat.mtimeMs && large.size === _stat.size)
            return large.data;

        const data = await this.vfs.readBinary(_filePath);
        if (data.length > this.fileCacheMaxEntryBytes)
            this.largeFile = { key: _filePath, mtimeMs: _stat.mtimeMs, size: _stat.size, data };
        else
            this.cacheFile(_filePath, _stat, data);
        return data;
    }

    /**
     * Parse a `Range: bytes=…` header against a known total size.
     * Returns null when there is no (single, satisfiable) range to serve,
     * the string 'invalid' when the client asked for an unsatisfiable one.
     */
    private parseRangeHeader(_req: IncomingMessage, _totalSize: number): ByteRange | 'invalid' | null
    {
        const header = _req.headers['range'];
        const match = header ? /^bytes=(\d*)-(\d*)$/.exec(String(header).trim()) : null;
        if (!match || _totalSize === 0) return null;

        let start: number;
        let end: number;
        if (match[1] === '')
        {
            // Suffix range: the final N bytes.
            const suffixLength = parseInt(match[2], 10);
            if (Number.isNaN(suffixLength) || suffixLength <= 0) return 'invalid';
            start = Math.max(0, _totalSize - suffixLength);
            end = _totalSize - 1;
        }
        else
        {
            start = parseInt(match[1], 10);
            end = match[2] === '' ? _totalSize - 1 : parseInt(match[2], 10);
            if (Number.isNaN(start) || Number.isNaN(end)) return 'invalid';
            if (end >= _totalSize) end = _totalSize - 1;
        }
        if (start > end || start >= _totalSize) return 'invalid';
        return { start, end };
    }

    /**
     * Store a file's bytes in the read cache, keyed by path and validated later by
     * mtime+size. Clears the cache when the byte budget would be exceeded (simple,
     * allocation-free eviction).
     */
    private cacheFile(_key: string, _stat: VaultFileStats, _data: Buffer): void
    {
        if (_data.length > this.fileCacheMaxEntryBytes)
            return;
        const existing = this.fileCache.get(_key);
        if (existing) this.fileCacheBytes -= existing.data.length;
        if (this.fileCacheBytes + _data.length > this.fileCacheMaxBytes) {
            this.fileCache.clear();
            this.fileCacheBytes = 0;
        }
        this.fileCache.set(_key, { mtimeMs: _stat.mtimeMs, size: _stat.size, data: _data });
        this.fileCacheBytes += _data.length;
    }
}
