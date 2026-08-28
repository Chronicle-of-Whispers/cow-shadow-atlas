'use strict'

import * as fs from "fs/promises";
import * as path from "path";
import { generateUniqueId } from '../shared/tools.js';

// Generated preview image (downscaled copy of the base map), used for link/embed
// previews so those don't have to load the full-size map image.
const THUMBNAIL_FILE = 'thumbnail.webp';

/**
 * Reads and writes every per-map artefact on disk: the `.samap` definition file,
 * the base map image, the fog mask (fog.bin), and the MapViewer object graph
 * (objects.json). Resolution of resource paths is delegated to the
 * {@link MapRegistry}; live-update notifications are forwarded through the
 * injected `onMapDataChanged` callback so this layer stays free of websocket logic.
 */
export class MapStore
{
    constructor(_registry, _vaultPath, _onMapDataChanged)
    {
        this.registry = _registry;
        this.vaultPath = _vaultPath;
        // (mapId) => void — invoked after a live save so the share layer can notify clients.
        this.onMapDataChanged = _onMapDataChanged || (() => {});

        // Cache of parsed map definition (.samap) objects keyed by mapId, validated
        // by file mtime. A single map load otherwise re-reads + re-parses the same
        // .samap several times (DM reload, /definition fetch, image lookup).
        this._defCache = new Map();

        // One serialized write chain per map id — see _queueWrite().
        this._writeChains = new Map();
    }

    /** Drop all cached state for a map (called when it is deleted or moved away). */
    forget(_mapId)
    {
        this._defCache.delete(_mapId);
        this._writeChains.delete(_mapId);
    }

    /**
     * Run a map's write task after the previous one for the same map finished.
     * The viewer's autosave can fire again while a save is still in flight, and two
     * concurrent writers on the same file would interleave into a corrupt result.
     */
    _queueWrite(_mapId, _task)
    {
        const previous = this._writeChains.get(_mapId) ?? Promise.resolve();
        const next = previous.then(_task, _task);
        // Keep the chain alive even after a failed task, but never let the stored
        // promise itself become an unhandled rejection.
        this._writeChains.set(_mapId, next.catch(() => {}));
        return next;
    }

    /**
     * Write via a temporary file and rename it into place. A plain writeFile leaves
     * a truncated file behind when it is interrupted (crash, cloud sync), which for
     * objects.json means the whole object graph is silently lost on the next load.
     */
    async _writeFileAtomic(_filePath, _content)
    {
        const tmpPath = `${_filePath}.${process.pid}.tmp`;
        try
        {
            await fs.writeFile(tmpPath, _content);
            await fs.rename(tmpPath, _filePath);
        }
        catch (e)
        {
            await fs.rm(tmpPath, { force: true }).catch(() => {});
            throw e;
        }
    }

    async addMap(_folder, _fileName, _id = generateUniqueId())
    {
        // Generate a "hidden" folder for the map data (hidden in Obsidian via the
        // leading dot). This folder holds all resources for the map.
        await fs.mkdir(path.join(this.vaultPath, _folder, '.cow-shadow-atlas', _id), { recursive: true });

        // Possible future additions to the definition: transformation data for the
        // map image (rotation) and for the scene (scale, position).
        const mapDefinitionObject = {
            id: _id,
            map: {
                file: ''
            }
        };

        // The .samap file itself was already created via Obsidian; (over)write its content.
        await this._writeFileAtomic(
            path.join(this.vaultPath, _folder, _fileName + '.samap'),
            JSON.stringify(mapDefinitionObject, null, '\t'),
        );

        // Register the new map so the server knows about it (needed e.g. to resolve
        // the id again when Obsidian later deletes the map).
        this.registry.register(_id, _folder ? _folder + '/' + _fileName + '.samap' : _fileName + '.samap');

        return _id;
    }

    /**
     * Create an independent duplicate of an existing map's server-side resources
     * (base image, fog, objects) under a brand-new id, and register the new map
     * at the given definition path. Returns the new id so the caller can write it
     * into the copied .samap file. Used when the user duplicates a map file via
     * Obsidian's "Make a copy", which would otherwise leave both files sharing the
     * same id and resource folder.
     */
    async duplicateMap(_sourceId, _newFilePath)
    {
        const newId = generateUniqueId();
        const sourceResourcePath = this.registry.getResourcePath(_sourceId);

        // Register first so getResourcePath() can resolve the new id's folder.
        this.registry.register(newId, _newFilePath);
        const newResourcePath = this.registry.getResourcePath(newId);

        try {
            if (sourceResourcePath) {
                // Recursively copy the source's resources into the new folder.
                await fs.cp(sourceResourcePath, newResourcePath, { recursive: true });
            } else {
                await fs.mkdir(newResourcePath, { recursive: true });
            }
        } catch (e) {
            // Even if the copy fails (e.g. the source had no resources yet), make
            // sure the new map has its own (empty) resource folder.
            console.error('Shadow Atlas: failed to copy map resources:', e);
            await fs.mkdir(newResourcePath, { recursive: true }).catch(() => {});
        }

        return newId;
    }

    async addFileToMap(_mapId, _type, _filename, _data)
    {
        switch (_type)
        {
            // A map image, replacing the current one. Adding a new map image resets
            // the fog of war (the old mask won't fit a different image).
            case 0:
                await this.updateMapImageForMap(_mapId, _filename, _data);
                break;

            // TODO: other files attached to the map become movable/resizable objects
            // residing beneath the fog layer.
            case 1:
                break;
        }
    }

    async getMapDefinitionObject(_mapId)
    {
        const registeredMap = this.registry.findById(_mapId);
        if (!registeredMap)
            return null;
        const mapDefinitionFilePath = path.join(this.vaultPath, registeredMap.filePath);
        // Return a cached parse if the file is unchanged. Hand back a deep copy so
        // callers (e.g. updateMapImageForMap) can mutate freely without corrupting
        // the cached object.
        let raw;
        let stat;
        try
        {
            stat = await fs.stat(mapDefinitionFilePath);
            const cached = this._defCache.get(_mapId);
            if (cached && cached.mtimeMs === stat.mtimeMs)
                return JSON.parse(JSON.stringify(cached.obj));
            raw = await fs.readFile(mapDefinitionFilePath, 'utf8');
        }
        catch (e)
        {
            // Definition deleted or unreadable: behave like an unknown map instead of
            // rejecting out of the caller (which would leave the view blank).
            console.error('Shadow Atlas: failed to read the map definition:', e);
            return null;
        }
        let mapDefinitionObject;
        try
        {
            mapDefinitionObject = JSON.parse(raw);
        }
        catch (e)
        {
            console.error('Shadow Atlas: failed to parse the map definition:', e);
            return null;
        }
        this._defCache.set(_mapId, { mtimeMs: stat.mtimeMs, obj: mapDefinitionObject });
        return JSON.parse(JSON.stringify(mapDefinitionObject));
    }

    async updateMapDefinitionFile(_mapId, _mapDefinitionObject)
    {
        const registeredMap = this.registry.findById(_mapId);
        if (!registeredMap)
            return;
        const mapDefinitionFilePath = path.join(this.vaultPath, registeredMap.filePath);
        // Same protection the object/fog writes get: serialized per map so a live-view
        // save and an image swap cannot interleave, and atomic so an interrupted write
        // never truncates the definition (which would orphan the whole map).
        await this._queueWrite(_mapId, () => this._writeFileAtomic(
            mapDefinitionFilePath,
            JSON.stringify(_mapDefinitionObject, null, '\t'),
        ));
        // Drop the cached parse; the next read picks up the new mtime/content.
        this._defCache.delete(_mapId);
    }

    async updateMapImageForMap(_mapId, _filename, _data)
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        const mapDefinitionObject = await this.getMapDefinitionObject(_mapId);
        if (!mapResourcePath || !mapDefinitionObject)
            return;
        if (!mapDefinitionObject.map)
            mapDefinitionObject.map = { file: '' };

        const oldFile = mapDefinitionObject.map.file;

        // Never let an upload/definition name escape the map's resource folder.
        const fileName = path.basename(String(_filename || ''));
        if (!fileName || fileName === '.' || fileName === '..')
            return;

        // Write the new image FIRST, and always truncate: appending onto a file
        // that still exists (same name as before, or a fragment left behind by an
        // aborted write) silently corrupts the image, and deleting the old image
        // up front would leave the map without any image at all if the write
        // fails. One file handle instead of appendFile-per-chunk also avoids
        // reopening the file for every chunk.
        const targetPath = path.join(mapResourcePath, fileName);
        const handle = await fs.open(targetPath, 'w');
        try
        {
            for (const chunkData of _data)
            {
                await handle.write(Buffer.from(chunkData));
            }
        }
        finally
        {
            await handle.close();
        }

        // Only now drop the previous image and the fog mask: the fog belongs to the
        // old image's dimensions and usually won't fit the new one.
        if (oldFile && path.basename(oldFile) === oldFile && oldFile !== fileName)
        {
            await fs.rm(path.join(mapResourcePath, oldFile), { force: true });
        }
        await fs.rm(path.join(mapResourcePath, 'fog.bin'), { force: true });
        // Legacy artefact of older versions; removed here so it can't resurface.
        await fs.rm(path.join(mapResourcePath, 'fogMask.png'), { force: true });
        // The thumbnail belongs to the old image too; drop it so a stale preview
        // can't outlive the image it was generated from (regenerated by the DM view).
        await fs.rm(path.join(mapResourcePath, THUMBNAIL_FILE), { force: true });

        // Record the new map image file name in the definition.
        mapDefinitionObject.map.file = fileName;
        await this.updateMapDefinitionFile(_mapId, mapDefinitionObject);
    }

    /** Store the generated preview image for a map (downscaled copy of the base image). */
    async saveMapThumbnail(_mapId, _data)
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath) return;
        await this._writeFileAtomic(path.join(mapResourcePath, THUMBNAIL_FILE), Buffer.from(_data));
    }

    /** Raw bytes of a map's generated thumbnail (null when none was generated yet). */
    async getMapThumbnail(_mapId)
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath) return null;
        try
        {
            return await fs.readFile(path.join(mapResourcePath, THUMBNAIL_FILE));
        }
        catch
        {
            return null;
        }
    }

    /** Cheap content key for a map's thumbnail (its mtime in ms), mirroring getMapImageMtime. */
    async getMapThumbnailMtime(_mapId)
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath) return 0;
        try
        {
            const stat = await fs.stat(path.join(mapResourcePath, THUMBNAIL_FILE));
            return stat.mtimeMs;
        }
        catch
        {
            return 0;
        }
    }

    /**
     * Absolute path of a map's base image file, or null when the map is unknown or
     * has no image yet. Single place that resolves resource folder + `map.file`.
     */
    async _resolveMapImagePath(_mapId)
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath)
            return null;
        const mapDefinitionObject = await this.getMapDefinitionObject(_mapId);
        const file = mapDefinitionObject?.map?.file;
        // A hand-edited or imported definition may carry a path instead of a plain
        // name; anything that would leave the resource folder is rejected.
        if (!file || path.basename(file) !== file)
            return null;
        return path.join(mapResourcePath, file);
    }

    /** Raw bytes of a map's base image (null when the map has no image yet). */
    async getMapImage(_mapId)
    {
        const imagePath = await this._resolveMapImagePath(_mapId);
        if (!imagePath)
            return null;
        try
        {
            return await fs.readFile(imagePath);
        }
        catch (e)
        {
            // A missing/unreadable image must behave like "no image yet", otherwise
            // the view fails to build at all and shows an empty pane.
            console.error('Shadow Atlas: failed to read the map image:', e);
            return null;
        }
    }

    /**
     * Name of the image file served for a map. Lets callers derive the correct
     * mime / media type without reading the (potentially multi-MB) image buffer.
     */
    async getMapImageFile(_mapId)
    {
        if (!this.registry.findById(_mapId))
            return null;
        const mapDefinitionObject = await this.getMapDefinitionObject(_mapId);
        return mapDefinitionObject?.map?.file ?? null;
    }

    /**
     * Cheap content key for a map's image file (its mtime in ms), used by the DM
     * view to decide whether its cached blob URL is still valid without reading
     * the (potentially multi-MB) image. Returns 0 when there is no image yet or
     * the file can't be stat'd.
     */
    async getMapImageMtime(_mapId)
    {
        try
        {
            const imagePath = await this._resolveMapImagePath(_mapId);
            if (!imagePath)
                return 0;
            const stat = await fs.stat(imagePath);
            return stat.mtimeMs;
        }
        catch
        {
            return 0;
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // MapViewer persistence
    //
    // The embedded MapViewer engine persists two artefacts per map through a
    // StorageAdapter: the object/layer graph (JSON) and the fog mask (a raw
    // grayscale buffer { w, h, d }). Both are stored inside the map's hidden
    // resource folder (.cow-shadow-atlas/<id>).
    // ─────────────────────────────────────────────────────────────────────────

    async getMapObjects(_mapId)
    {
        try
        {
            const filePath = path.join(this.registry.getResourcePath(_mapId), 'objects.json');
            return JSON.parse(await fs.readFile(filePath, 'utf8'));
        }
        catch
        {
            return null;
        }
    }

    async saveMapObjects(_mapId, _data, _liveView = true)
    {
        // The map can be unregistered while its view is still open (definition file
        // deleted or moved), and getResourcePath() then returns null — without this
        // guard every autosave would throw out of the viewer's storage adapter.
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath)
            return;
        const filePath = path.join(mapResourcePath, 'objects.json');
        await this._queueWrite(_mapId, () => this._writeFileAtomic(filePath, JSON.stringify(_data)));
        if (_liveView) {
            this.onMapDataChanged(_mapId);
        }
    }

    /**
     * Player-facing view of the object graph: layers flagged `playerVisible: false`
     * and every object living on them are stripped out entirely. The read-only
     * viewer already hides them client-side, but the raw file must never leave the
     * DM's machine — otherwise anyone can read the hidden content off the wire.
     * `meta.fogPosition` is an index into the combined (object layers + fog) list,
     * so it is recomputed against the reduced layer list.
     */
    async getMapObjectsForPlayers(_mapId)
    {
        const data = await this.getMapObjects(_mapId);
        if (!data || !Array.isArray(data.layerDefs))
            return data;

        const hiddenLayerIds = new Set();
        const visibleLayerDefs = [];
        const fogPosition = data.meta?.fogPosition ?? data.layerDefs.length;
        let visibleLayersBeforeFog = 0;

        data.layerDefs.forEach((layerDef, index) =>
        {
            if (layerDef?.playerVisible === false)
            {
                hiddenLayerIds.add(layerDef.id);
                return;
            }
            if (index < fogPosition)
                visibleLayersBeforeFog++;
            visibleLayerDefs.push(layerDef);
        });

        if (hiddenLayerIds.size === 0)
            return data;

        return {
            ...data,
            layerDefs: visibleLayerDefs,
            objects: (data.objects ?? []).filter((o) => !hiddenLayerIds.has(o?.layer)),
            meta: { ...(data.meta ?? {}), fogPosition: visibleLayersBeforeFog },
        };
    }

    // Fog mask binary layout: little-endian uint32 width, uint32 height, then
    // width*height grayscale bytes. Compact and avoids a PNG encode/decode pass.
    async getMapFog(_mapId)
    {
        try
        {
            const filePath = path.join(this.registry.getResourcePath(_mapId), 'fog.bin');
            const buf = await fs.readFile(filePath);
            if (buf.length < 8) return null;
            const w = buf.readUInt32LE(0);
            const h = buf.readUInt32LE(4);
            // Header and payload must match. A truncated file (crash during save,
            // partial cloud sync) would otherwise be handed on as a too-short
            // buffer and only fail later, in the viewer's ImageData(w, h) call.
            if (buf.length < 8 + w * h) return null;
            // Copy ONLY the pixel region into its own ArrayBuffer. Note: Buffer's
            // subarray/slice return views over the file's larger ArrayBuffer, so
            // using .buffer directly would hand back the header bytes too and
            // break the consumer's ImageData(w, h) reconstruction.
            const start = buf.byteOffset + 8;
            const d = buf.buffer.slice(start, start + w * h);
            return { w, h, d };
        }
        catch
        {
            return null;
        }
    }

    async saveMapFog(_mapId, _data, _liveView = true)
    {
        // See saveMapObjects: an unregistered map must not blow up the autosave.
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath)
            return;
        const filePath = path.join(mapResourcePath, 'fog.bin');
        const pixels = Buffer.from(_data.d);
        const header = Buffer.alloc(8);
        header.writeUInt32LE(_data.w >>> 0, 0);
        header.writeUInt32LE(_data.h >>> 0, 4);
        const buffer = Buffer.concat([header, pixels]);
        await this._queueWrite(_mapId, () => this._writeFileAtomic(filePath, buffer));
        if (_liveView) {
            this.onMapDataChanged(_mapId);
        }
    }
}
