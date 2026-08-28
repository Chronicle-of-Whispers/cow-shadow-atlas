/******************************************************************************************************
* Copyright         : 2024 ChriD
* Description       : A static http server and webspcket server to serve data for the client views
*                     It's using the standard http module of node.js and the ws module for websockets
* Revision History  :
* Date				Author    		Comments
* -----------------------------------------------------------------------------------------------------
* 17/01/2025		ChriD		    Created
*
/*****************************************************************************************************/

import url from 'url';
import fs from 'fs/promises';
import { createReadStream } from 'fs';
import path from 'path';
import http from 'http';
import { WebSocketServer } from 'ws';
import { mimeTypeForExtension } from '../shared/mime.js';
import { DEFAULT_PORT_RANGE, DEFAULT_BIND_HOST } from '../shared/constants.js';


export class HttpServer extends EventTarget
{
    constructor(_serverApp, _staticAssets, _resourceDataRootPath, _portRange = DEFAULT_PORT_RANGE, _bindHost = DEFAULT_BIND_HOST)
    {
        super(); 

        this.serverApp = _serverApp;
        this.resourceDataRootPath = _resourceDataRootPath;
        // The player page (index.html + its bundle), inlined into main.js at build
        // time and served from memory, keyed by file name.
        this.staticAssets = _staticAssets || {};
        // The configurable port range to try when binding. We start at `start` and
        // walk up to `end` (inclusive) until we find a free port. `port` holds the
        // port we actually bound to once `run()` resolves.
        this.portRange = _portRange;
        this.port = _portRange.start;
        // Network interface to bind to ('0.0.0.0' = LAN, '127.0.0.1' = local only).
        this.bindHost = _bindHost || DEFAULT_BIND_HOST;
        this.httpServer = null;
        this.webSocketServer = null;        

        // Small in-memory read cache for served files (map images, fog.bin,
        // objects.json). Entries are validated against the file's
        // mtime+size on every request, so they self-invalidate when a file changes
        // and there's no need to hook save paths. Bounded by a byte budget to keep
        // memory in check; very large files are streamed from disk and not cached.
        this._fileCache = new Map();
        this._fileCacheBytes = 0;
        this._fileCacheMaxBytes = 64 * 1024 * 1024;   // 64 MB total budget
        this._fileCacheMaxEntryBytes = 16 * 1024 * 1024; // don't cache single files > 16 MB
    }

    getMimeTypeFromFileExtension(_fileExtension)
    {
        return mimeTypeForExtension(_fileExtension);
    }

    async close()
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
            await new Promise((resolve) => {
                try { webSocketServer.close(() => resolve()); }
                catch { resolve(); }
            });
        }

        if (httpServer)
        {
            // Drop keep-alive connections, otherwise close() waits for them to time out.
            try { httpServer.closeAllConnections?.(); } catch { /* ignore */ }
            await new Promise((resolve) => {
                try
                {
                    if (!httpServer.listening) { resolve(); return; }
                    httpServer.close(() => resolve());
                }
                catch { resolve(); }
            });
        }

        this._fileCache.clear();
        this._fileCacheBytes = 0;
    }

    /**
     * Safely resolve a (possibly URL-encoded) relative request path against a base
     * directory and guarantee the result stays inside that base. Decoding happens
     * here, BEFORE resolution, so encoded traversal sequences (e.g. %2e%2e) cannot
     * slip past normalization and escape the directory. Returns an absolute path,
     * or null if the path is malformed or would escape the base.
     * @param {string} _baseDir
     * @param {string} _relativePath
     * @returns {string|null}
     */
    _resolveWithinBase(_baseDir, _relativePath)
    {
        let decoded;
        try { decoded = decodeURIComponent(_relativePath); }
        catch { return null; }

        const resolvedBase = path.resolve(_baseDir);
        const resolved = path.resolve(resolvedBase, '.' + path.sep + decoded);
        const rel = path.relative(resolvedBase, resolved);
        if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
            return null;
        return resolved;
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
    _createServers()
    {
        this.httpServer = http.createServer((_req, _res) => {
            // handleRequest is async: without this catch a rejection would become an
            // unhandled promise rejection AND leave the request hanging until the
            // client times out.
            Promise.resolve()
                .then(() => this.handleRequest(_req, _res))
                .catch((e) => {
                    console.error('Shadow Atlas: request failed:', e);
                    try
                    {
                        if (!_res.headersSent) _res.statusCode = 500;
                        if (!_res.writableEnded) _res.end('Internal server error');
                    }
                    catch { /* connection already gone */ }
                });
        });

        this.webSocketServer = new WebSocketServer({
            server : this.httpServer,
            // Players never send anything; without a limit any LAN client could make
            // the server buffer up to ws's 100 MB default per message.
            maxPayload : 64 * 1024
        });

        // IMPORTANT: ws re-emits the underlying http server's 'error' event onto the
        // WebSocketServer instance (and it registers that listener here, before our
        // own http 'error' handler in run()). Without an 'error' listener on the
        // WebSocketServer, an EADDRINUSE during listen() becomes an unhandled 'error'
        // event that throws synchronously — which previously aborted the whole port
        // fallback. We swallow it here; the actual retry is driven by the http
        // server's 'error' handler in run().
        this.webSocketServer.on('error', (_e) => {
            // intentionally no-op (logged by the http error handler if fatal)
        });

        this.webSocketServer.on('connection', (_socket) => {
            // ws emits socket-level errors (client reset, broken pipe) on the socket
            // itself. Without a listener Node turns them into a thrown exception in
            // the Obsidian process — triggerable by any device on the LAN.
            _socket.on('error', () => { /* client dropped — nothing to recover */ });

            const send = (_message) => {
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

    run()
    {
        // Try to bind to a free port within the configured range. If the current
        // candidate is already in use (EADDRINUSE) we advance to the next port and
        // retry, up to `portRange.end`. Resolves with the port we successfully bound
        // to so callers can surface it (e.g. in the share-info badge / settings).
        const startPort = parseInt(this.portRange.start);
        const endPort = parseInt(this.portRange.end);

        return new Promise((resolve, reject) => {
            let currentPort = isNaN(startPort) ? 8000 : startPort;
            const lastPort = isNaN(endPort) ? currentPort : endPort;

            const tryListen = () => {
                // Build a clean server pair for this attempt. Any previous failed
                // server is discarded (its handle is unusable after EADDRINUSE).
                this._createServers();

                const onError = (e) => {
                    this.httpServer.removeListener('listening', onListening);
                    // Tear down the failed server so it doesn't linger / leak.
                    try { this.webSocketServer.close(); } catch { /* ignore */ }
                    try { this.httpServer.close(); } catch { /* ignore */ }

                    if (e && e.code === 'EADDRINUSE' && currentPort < lastPort) {
                        currentPort++;
                        setImmediate(tryListen);
                        return;
                    }
                    console.error('Shadow Atlas: failed to start the local HTTP server:', e);
                    reject(e);
                };

                const onListening = () => {
                    this.port = currentPort;
                    this.httpServer.removeListener('error', onError);
                    resolve(currentPort);
                };

                this.httpServer.once('error', onError);
                this.httpServer.once('listening', onListening);

                // Bind to the configured host. '0.0.0.0' makes the server reachable
                // from other devices on the LAN (using the host machine's IPv4
                // address); '127.0.0.1' restricts it to this machine. Note: an
                // explicit IPv4 host is used on purpose — without one Node binds to
                // the IPv6 wildcard '::', which on some Windows setups is not
                // dual-stacked and therefore unreachable via the IPv4 LAN address.
                this.httpServer.listen(currentPort, this.bindHost);
            };

            tryListen();
        });
    }

    sendDataToClients(_data)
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
    _isMapAccessible(_mapId)
    {
        if (!_mapId) return false;
        if (!this.serverApp.getRegisteredMapInformation(_mapId)) return false;
        return !!this.serverApp.isMapShared?.(_mapId);
    }

    async handleRequest(_req, _res)
    {
        const parsedUrl = url.parse(_req.url);        
        const sanitizePath = path.normalize(parsedUrl.pathname).replace(/^(\.\.[/\\])+/, '');  
        const pathArray = sanitizePath.split(path.sep);
        const basePath = pathArray[1];        

        // the server will return the content of the ".samap" file if we we will use a path like 
        // "http://localhost:8000/definition/[mapid]"
        if(basePath === 'definition')
        {
            const mapId = pathArray[2];
            // check if we have a map with the given id, otherwise if no id was given, we return the
            // information of all registered maps
            if(mapId)
            {
                if(this._isMapAccessible(mapId))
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
        // resource path is here for getting all the resources like images, aso for the given map. I will
        // look like "http://localhost:8000/resources/[mapid]/[imagename].png" for the map image
        else if(basePath === 'resources')
        {
            const mapId = pathArray[2];
            if(mapId)
            {
                const mapResourcePath = this.serverApp.getMapResourcePath(mapId);
                if(this._isMapAccessible(mapId) && mapResourcePath)                
                {
                    const resourceFile = pathArray.slice(3, pathArray.length).join(path.sep);
                    const resourceFilePath = this._resolveWithinBase(mapResourcePath, resourceFile);
                    if(!resourceFilePath)
                    {
                        this.handleRequestError(403, `Forbidden`, _res);
                        return;
                    }
                    // The object graph is never served raw: layers flagged
                    // "not visible for players" (and their objects) are stripped
                    // server-side so hidden content never reaches a player client.
                    if(path.basename(resourceFilePath).toLowerCase() === 'objects.json')
                    {
                        const objects = await this.serverApp.getMapObjectsForPlayers(mapId);
                        if(!objects)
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
        else if(basePath === 'overlay-assets')
        {
            const assetId = pathArray[2];
            if (!assetId) {
                this.handleRequestError(404, `No overlay asset id given!`, _res);
                return;
            }
            const asset = this.serverApp.getOverlayAsset?.(assetId);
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
        else if(basePath === 'pins')
        {
            const pinId = pathArray[2];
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
        // all other path's are handled as static requests and are answered from the
        // player page assets that were inlined into the plugin bundle at build time
        else
        {
            let assetName;
            try { assetName = decodeURIComponent(sanitizePath); }
            catch { this.handleRequestError(400, `Bad request`, _res); return; }

            assetName = assetName.replace(/[\\/]+/g, '/').replace(/^\/+/, '');
            if (assetName === '' || assetName.endsWith('/')) assetName += 'index.html';

            const asset = this.staticAssets[assetName];
            if (asset === undefined) { this.handleRequestError(404, `File not found!`, _res); return; }

            _res.setHeader('Content-type', this.getMimeTypeFromFileExtension(path.extname(assetName)));
            _res.setHeader('Cache-Control', 'no-cache');
            _res.end(asset);
        }            
    }

    handleRequestError(_statusCode, _errorText, _res)
    {
        _res.statusCode = _statusCode || 404;
        _res.end(_errorText || `Error`);  
    }

    /**
     * Serve an in-memory Buffer with HTTP Range support so <video>/<audio>
     * elements can seek (a seek sends a `Range:` header and expects a 206
     * partial response). Falls back to a normal 200 full-body response.
     */
    handleRequestServeBuffer(_buffer, _contentType, _req, _res)
    {
        const total = _buffer.length;
        _res.setHeader('Content-Type', _contentType);
        _res.setHeader('Cache-Control', 'no-cache');
        _res.setHeader('Accept-Ranges', 'bytes');

        const rangeHeader = _req && _req.headers ? _req.headers['range'] : undefined;
        const match = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim()) : null;
        if (match) {
            let start = match[1] === '' ? null : parseInt(match[1], 10);
            let end = match[2] === '' ? null : parseInt(match[2], 10);
            if (start === null && end !== null) {
                // Suffix range: the final `end` bytes.
                start = Math.max(0, total - end);
                end = total - 1;
            } else {
                if (start === null) start = 0;
                if (end === null || end >= total) end = total - 1;
            }
            if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
                _res.statusCode = 416;
                _res.setHeader('Content-Range', `bytes */${total}`);
                _res.end();
                return;
            }
            const chunk = _buffer.subarray(start, end + 1);
            _res.statusCode = 206;
            _res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
            _res.setHeader('Content-Length', chunk.length);
            _res.end(chunk);
            return;
        }

        _res.statusCode = 200;
        _res.setHeader('Content-Length', total);
        _res.end(_buffer);
    }


    async handleRequestServeFile(_filePath, _req, _res)
    {
        // NOTE: paths reaching here are already decoded and validated by
        // _resolveWithinBase(); do not decode again (that previously let encoded
        // traversal sequences escape the served directory).
        // All disk access is async on purpose: the sync variants blocked the event
        // loop (and with it every websocket broadcast) for the duration of a
        // multi-MB map image read.
        let stat;
        try
        {
            stat = await fs.stat(_filePath);
        }
        catch
        {
            _res.statusCode = 404;
            _res.end(`File not found!`);
            return;
        }

        if (stat.isDirectory()) {
            await this.handleRequestServeFile(path.join(_filePath, 'index.html'), _req, _res);
            return;
        }

        // Caching: resources (map image, fog.bin, objects.json, shared scripts)
        // are served with validators so the browser keeps them in its cache and
        // only re-downloads when they actually change. 'no-cache' = keep cached
        // copy but always revalidate; the ETag/Last-Modified check below then
        // returns 304 (headers only) instead of re-sending multi-MB bodies on
        // every map reload / player reconnect.
        const ext = path.parse(_filePath).ext;
        const eTag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
        _res.setHeader('ETag', eTag);
        _res.setHeader('Last-Modified', stat.mtime.toUTCString());
        _res.setHeader('Cache-Control', 'no-cache');

        const ifNoneMatch = _req && _req.headers ? _req.headers['if-none-match'] : undefined;
        const ifModifiedSince = _req && _req.headers ? _req.headers['if-modified-since'] : undefined;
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
        const range = this._parseRangeHeader(_req, stat.size);
        if (range === 'invalid') {
            _res.statusCode = 416;
            _res.setHeader('Content-Range', `bytes */${stat.size}`);
            _res.end();
            return;
        }
        if (range) {
            this._serveFileRange(_filePath, range, stat.size, ext, _res);
            return;
        }

        // Serve from the in-memory cache when the file hasn't changed since it
        // was cached (mtime + size match), avoiding a disk read per request.
        const cached = this._fileCache.get(_filePath);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            _res.setHeader('Content-type', this.getMimeTypeFromFileExtension(ext));
            _res.end(cached.data);
            return;
        }

        // Files above the cache limit are streamed: a map background can be a
        // multi-hundred-MB video, and buffering it per request (times the number of
        // players) would blow up the Obsidian process's memory.
        if (stat.size > this._fileCacheMaxEntryBytes) {
            _res.setHeader('Content-type', this.getMimeTypeFromFileExtension(ext));
            _res.setHeader('Content-Length', stat.size);
            this._pipeStream(createReadStream(_filePath), _res);
            return;
        }

        let data;
        try
        {
            data = await fs.readFile(_filePath);
        }
        catch (e)
        {
            // Never echo the error to the client: it contains the absolute path of
            // the file inside the user's vault.
            console.error('Shadow Atlas: failed to read a requested file:', e);
            _res.statusCode = 500;
            _res.end('Internal server error');
            return;
        }

        this._cacheFile(_filePath, stat, data);
        _res.setHeader('Content-type', this.getMimeTypeFromFileExtension(ext));
        _res.end(data);
    }

    /**
     * Parse a `Range: bytes=…` header against a known total size.
     * Returns null when there is no (single, satisfiable) range to serve,
     * the string 'invalid' when the client asked for an unsatisfiable one.
     * @returns {{start: number, end: number}|'invalid'|null}
     */
    _parseRangeHeader(_req, _totalSize)
    {
        const header = _req && _req.headers ? _req.headers['range'] : undefined;
        const match = header ? /^bytes=(\d*)-(\d*)$/.exec(String(header).trim()) : null;
        if (!match || _totalSize === 0) return null;

        let start;
        let end;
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

    /** Send a 206 partial response, reading only the requested slice from disk. */
    _serveFileRange(_filePath, _range, _totalSize, _ext, _res)
    {
        const length = _range.end - _range.start + 1;
        _res.statusCode = 206;
        _res.setHeader('Content-Type', this.getMimeTypeFromFileExtension(_ext));
        _res.setHeader('Content-Range', `bytes ${_range.start}-${_range.end}/${_totalSize}`);
        _res.setHeader('Content-Length', length);
        // Streamed instead of buffered: a client may legitimately ask for the whole
        // file (`bytes=0-`) of a large video map background.
        this._pipeStream(createReadStream(_filePath, { start: _range.start, end: _range.end }), _res);
    }

    /** Pipe a read stream into the response, ending it cleanly on read errors. */
    _pipeStream(_stream, _res)
    {
        _stream.on('error', (e) => {
            console.error('Shadow Atlas: failed to read a requested file:', e);
            if (!_res.headersSent) _res.statusCode = 500;
            _res.end();
        });
        // Abort the disk read when the client goes away mid-download.
        _res.on('close', () => _stream.destroy());
        _stream.pipe(_res);
    }

    /**
     * Store a file's bytes in the read cache, keyed by path and validated later by
     * mtime+size. Skips oversized files and clears the cache when the byte budget
     * would be exceeded (simple, allocation-free eviction).
     */
    _cacheFile(_key, _stat, _data)
    {
        if (_data.length > this._fileCacheMaxEntryBytes)
            return;
        const existing = this._fileCache.get(_key);
        if (existing) this._fileCacheBytes -= existing.data.length;
        if (this._fileCacheBytes + _data.length > this._fileCacheMaxBytes) {
            this._fileCache.clear();
            this._fileCacheBytes = 0;
        }
        this._fileCache.set(_key, { mtimeMs: _stat.mtimeMs, size: _stat.size, data: _data });
        this._fileCacheBytes += _data.length;
    }

}