import { joinPath, baseName } from '../shared/vault-fs';
import type { VaultFs } from '../shared/vault-fs';
import type { MapRegistry } from './map-registry';
import { generateUniqueId } from '../shared/tools';

// Generated preview image (downscaled copy of the base map), used for link/embed
// previews so those don't have to load the full-size map image.
const THUMBNAIL_FILE = 'thumbnail.webp';

export interface MapDefinition
{
    id?: string;
    map?: { file?: string };
    [key: string]: unknown;
}

/** Raw grayscale fog mask: width, height and `w * h` alpha bytes. */
export interface FogData
{
    w: number;
    h: number;
    d: ArrayBuffer;
}

export interface LayerDef
{
    id?: string;
    playerVisible?: boolean;
    [key: string]: unknown;
}

/** The MapViewer engine's persisted object graph (objects.json). */
export interface MapObjects
{
    layerDefs?: LayerDef[];
    objects?: { layer?: string; [key: string]: unknown }[];
    meta?: { fogPosition?: number; [key: string]: unknown };
    [key: string]: unknown;
}

/**
 * Reads and writes every per-map artefact in the vault: the `.samap` definition
 * file, the base map image, the fog mask (fog.bin), and the MapViewer object graph
 * (objects.json). All I/O goes through {@link VaultFs} (Obsidian's DataAdapter);
 * resolution of resource paths is delegated to the
 * {@link MapRegistry}; live-update notifications are forwarded through the
 * injected `onMapDataChanged` callback so this layer stays free of websocket logic.
 */
export class MapStore
{
    // Cache of parsed map definition (.samap) objects keyed by mapId, validated
    // by file mtime. A single map load otherwise re-reads + re-parses the same
    // .samap several times (DM reload, /definition fetch, image lookup).
    private readonly defCache = new Map<string, { mtimeMs: number; obj: MapDefinition }>();

    // One serialized write chain per map id — see queueWrite().
    private readonly writeChains = new Map<string, Promise<unknown>>();

    constructor(
        private readonly registry: MapRegistry,
        private readonly vfs: VaultFs,
        /** Invoked after a live save so the share layer can notify clients. */
        private readonly onMapDataChanged: (_mapId: string) => void = () => { /* no-op */ },
    ) {}

    /** Drop all cached state for a map (called when it is deleted or moved away). */
    forget(_mapId: string): void
    {
        this.defCache.delete(_mapId);
        this.writeChains.delete(_mapId);
    }

    /**
     * Run a map's write task after the previous one for the same map finished.
     * The viewer's autosave can fire again while a save is still in flight, and two
     * concurrent writers on the same file would interleave into a corrupt result.
     */
    private queueWrite(_mapId: string, _task: () => Promise<void>): Promise<void>
    {
        const previous = this.writeChains.get(_mapId) ?? Promise.resolve();
        const next = previous.then(_task, _task);
        // Keep the chain alive even after a failed task, but never let the stored
        // promise itself become an unhandled rejection.
        this.writeChains.set(_mapId, next.catch(() => { /* reported by the caller */ }));
        return next;
    }

    /**
     * Write via a temporary file and move it into place.
     * See VaultFs.writeAtomic() for why a plain write is not enough — and why this
     * must only ever target files inside the hidden resource folder.
     */
    private writeResourceAtomic(_filePath: string, _content: string | ArrayBufferView): Promise<void>
    {
        return this.vfs.writeAtomic(_filePath, _content);
    }

    /**
     * Write a map's `.samap` definition. Unlike the resource files this is a real,
     * Obsidian-indexed vault file, so it is written in place: renaming a temp file
     * onto it makes Obsidian report the old file as deleted, and the plugin's own
     * delete handler would then wipe the map's resource folder.
     */
    private writeMapDefinition(_filePath: string, _content: string): Promise<void>
    {
        return this.vfs.writeText(_filePath, _content);
    }

    async addMap(_folder: string, _fileName: string, _id: string = generateUniqueId()): Promise<string>
    {
        // Generate a "hidden" folder for the map data (hidden in Obsidian via the
        // leading dot). This folder holds all resources for the map.
        await this.vfs.mkdir(joinPath(_folder, '.cow-shadow-atlas', _id));

        // Possible future additions to the definition: transformation data for the
        // map image (rotation) and for the scene (scale, position).
        const mapDefinitionObject: MapDefinition = {
            id: _id,
            map: { file: '' },
        };

        // The .samap file itself was already created via Obsidian; (over)write its content.
        await this.writeMapDefinition(
            joinPath(_folder, _fileName + '.samap'),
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
    async duplicateMap(_sourceId: string, _newFilePath: string): Promise<string>
    {
        const newId = generateUniqueId();
        const sourceResourcePath = this.registry.getResourcePath(_sourceId);

        // Register first so getResourcePath() can resolve the new id's folder.
        this.registry.register(newId, _newFilePath);
        const newResourcePath = this.registry.getResourcePath(newId);
        if (!newResourcePath) return newId;

        try {
            if (sourceResourcePath) {
                // Recursively copy the source's resources into the new folder.
                await this.vfs.copyDir(sourceResourcePath, newResourcePath);
            } else {
                await this.vfs.mkdir(newResourcePath);
            }
        } catch (e) {
            // Even if the copy fails (e.g. the source had no resources yet), make
            // sure the new map has its own (empty) resource folder.
            console.error('Shadow Atlas: failed to copy map resources:', e);
            await this.vfs.mkdir(newResourcePath).catch(() => { /* nothing else we can do */ });
        }

        return newId;
    }

    async addFileToMap(_mapId: string, _type: number, _filename: string, _data: ArrayBuffer[]): Promise<void>
    {
        // Type 0 is a map image, replacing the current one. Adding a new map image
        // resets the fog of war (the old mask won't fit a different image).
        // TODO: other types become movable/resizable objects beneath the fog layer.
        if (_type === 0)
            await this.updateMapImageForMap(_mapId, _filename, _data);
    }

    async getMapDefinitionObject(_mapId: string): Promise<MapDefinition | null>
    {
        const registeredMap = this.registry.findById(_mapId);
        if (!registeredMap)
            return null;
        const mapDefinitionFilePath = registeredMap.filePath;
        // Return a cached parse if the file is unchanged. Hand back a deep copy so
        // callers (e.g. updateMapImageForMap) can mutate freely without corrupting
        // the cached object.
        const stat = await this.vfs.stat(mapDefinitionFilePath);
        if (!stat)
        {
            // Definition deleted or unreadable: behave like an unknown map instead of
            // rejecting out of the caller (which would leave the view blank).
            console.error('Shadow Atlas: failed to read the map definition:', mapDefinitionFilePath);
            return null;
        }
        const cached = this.defCache.get(_mapId);
        if (cached && cached.mtimeMs === stat.mtimeMs)
            return JSON.parse(JSON.stringify(cached.obj)) as MapDefinition;

        let raw: string;
        try
        {
            raw = await this.vfs.readText(mapDefinitionFilePath);
        }
        catch (e)
        {
            console.error('Shadow Atlas: failed to read the map definition:', e);
            return null;
        }

        let mapDefinitionObject: MapDefinition;
        try
        {
            mapDefinitionObject = JSON.parse(raw) as MapDefinition;
        }
        catch (e)
        {
            console.error('Shadow Atlas: failed to parse the map definition:', e);
            return null;
        }
        this.defCache.set(_mapId, { mtimeMs: stat.mtimeMs, obj: mapDefinitionObject });
        return JSON.parse(JSON.stringify(mapDefinitionObject)) as MapDefinition;
    }

    async updateMapDefinitionFile(_mapId: string, _mapDefinitionObject: MapDefinition): Promise<void>
    {
        const registeredMap = this.registry.findById(_mapId);
        if (!registeredMap)
            return;
        const mapDefinitionFilePath = registeredMap.filePath;
        // Serialized per map so a live-view save and an image swap cannot interleave.
        await this.queueWrite(_mapId, () => this.writeMapDefinition(
            mapDefinitionFilePath,
            JSON.stringify(_mapDefinitionObject, null, '\t'),
        ));
        // Drop the cached parse; the next read picks up the new mtime/content.
        this.defCache.delete(_mapId);
    }

    async updateMapImageForMap(_mapId: string, _filename: string, _data: ArrayBuffer[]): Promise<void>
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        const mapDefinitionObject = await this.getMapDefinitionObject(_mapId);
        if (!mapResourcePath || !mapDefinitionObject)
            return;
        mapDefinitionObject.map ??= { file: '' };

        const oldFile = mapDefinitionObject.map.file;

        // Never let an upload/definition name escape the map's resource folder.
        const fileName = baseName(String(_filename || ''));
        if (!fileName || fileName === '.' || fileName === '..')
            return;

        // Write the new image FIRST, and always truncate: appending onto a file
        // that still exists (same name as before, or a fragment left behind by an
        // aborted write) silently corrupts the image.
        const targetPath = joinPath(mapResourcePath, fileName);
        await this.vfs.writeBinary(targetPath, Buffer.concat(_data.map((chunk) => Buffer.from(chunk))));

        // Only now drop the previous image and the fog mask: the fog belongs to the
        // old image's dimensions and usually won't fit the new one.
        if (oldFile && baseName(oldFile) === oldFile && oldFile !== fileName)
        {
            await this.vfs.remove(joinPath(mapResourcePath, oldFile));
        }
        await this.vfs.remove(joinPath(mapResourcePath, 'fog.bin'));
        // Legacy artefact of older versions; removed here so it can't resurface.
        await this.vfs.remove(joinPath(mapResourcePath, 'fogMask.png'));
        // The thumbnail belongs to the old image too; drop it so a stale preview
        // can't outlive the image it was generated from (regenerated by the DM view).
        await this.vfs.remove(joinPath(mapResourcePath, THUMBNAIL_FILE));

        // Record the new map image file name in the definition.
        mapDefinitionObject.map.file = fileName;
        await this.updateMapDefinitionFile(_mapId, mapDefinitionObject);
    }

    /** Store the generated preview image for a map (downscaled copy of the base image). */
    async saveMapThumbnail(_mapId: string, _data: ArrayBuffer): Promise<void>
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath) return;
        await this.writeResourceAtomic(joinPath(mapResourcePath, THUMBNAIL_FILE), Buffer.from(_data));
    }

    /** Raw bytes of a map's generated thumbnail (null when none was generated yet). */
    async getMapThumbnail(_mapId: string): Promise<Buffer | null>
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath) return null;
        try
        {
            return await this.vfs.readBinary(joinPath(mapResourcePath, THUMBNAIL_FILE));
        }
        catch
        {
            return null;
        }
    }

    /** Cheap content key for a map's thumbnail (its mtime in ms), mirroring getMapImageMtime. */
    async getMapThumbnailMtime(_mapId: string): Promise<number>
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath) return 0;
        const stat = await this.vfs.stat(joinPath(mapResourcePath, THUMBNAIL_FILE));
        return stat ? stat.mtimeMs : 0;
    }

    /**
     * Vault-relative path of a map's base image file, or null when the map is
     * unknown or has no image yet. Single place that resolves resource folder +
     * `map.file`.
     */
    private async resolveMapImagePath(_mapId: string): Promise<string | null>
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath)
            return null;
        const mapDefinitionObject = await this.getMapDefinitionObject(_mapId);
        const file = mapDefinitionObject?.map?.file;
        // A hand-edited or imported definition may carry a path instead of a plain
        // name; anything that would leave the resource folder is rejected.
        if (!file || baseName(file) !== file)
            return null;
        return joinPath(mapResourcePath, file);
    }

    /** Raw bytes of a map's base image (null when the map has no image yet). */
    async getMapImage(_mapId: string): Promise<Buffer | null>
    {
        const imagePath = await this.resolveMapImagePath(_mapId);
        if (!imagePath)
            return null;
        try
        {
            return await this.vfs.readBinary(imagePath);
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
    async getMapImageFile(_mapId: string): Promise<string | null>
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
    async getMapImageMtime(_mapId: string): Promise<number>
    {
        const imagePath = await this.resolveMapImagePath(_mapId);
        if (!imagePath)
            return 0;
        const stat = await this.vfs.stat(imagePath);
        return stat ? stat.mtimeMs : 0;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // MapViewer persistence
    //
    // The embedded MapViewer engine persists two artefacts per map through a
    // StorageAdapter: the object/layer graph (JSON) and the fog mask (a raw
    // grayscale buffer { w, h, d }). Both are stored inside the map's hidden
    // resource folder (.cow-shadow-atlas/<id>).
    // ─────────────────────────────────────────────────────────────────────────

    async getMapObjects(_mapId: string): Promise<MapObjects | null>
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath)
            return null;
        try
        {
            return JSON.parse(await this.vfs.readText(joinPath(mapResourcePath, 'objects.json'))) as MapObjects;
        }
        catch
        {
            return null;
        }
    }

    async saveMapObjects(_mapId: string, _data: MapObjects, _liveView = true): Promise<void>
    {
        // The map can be unregistered while its view is still open (definition file
        // deleted or moved), and getResourcePath() then returns null — without this
        // guard every autosave would throw out of the viewer's storage adapter.
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath)
            return;
        const filePath = joinPath(mapResourcePath, 'objects.json');
        await this.queueWrite(_mapId, () => this.writeResourceAtomic(filePath, JSON.stringify(_data)));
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
    async getMapObjectsForPlayers(_mapId: string): Promise<MapObjects | null>
    {
        const data = await this.getMapObjects(_mapId);
        if (!data || !Array.isArray(data.layerDefs))
            return data;

        const hiddenLayerIds = new Set<string | undefined>();
        const visibleLayerDefs: LayerDef[] = [];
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
    async getMapFog(_mapId: string): Promise<FogData | null>
    {
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath)
            return null;
        try
        {
            const buf = await this.vfs.readBinary(joinPath(mapResourcePath, 'fog.bin'));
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
            const d = buf.buffer.slice(start, start + w * h) as ArrayBuffer;
            return { w, h, d };
        }
        catch
        {
            return null;
        }
    }

    async saveMapFog(_mapId: string, _data: FogData, _liveView = true): Promise<void>
    {
        // See saveMapObjects: an unregistered map must not blow up the autosave.
        const mapResourcePath = this.registry.getResourcePath(_mapId);
        if (!mapResourcePath)
            return;
        const filePath = joinPath(mapResourcePath, 'fog.bin');
        const pixels = Buffer.from(_data.d);
        const header = Buffer.alloc(8);
        header.writeUInt32LE(_data.w >>> 0, 0);
        header.writeUInt32LE(_data.h >>> 0, 4);
        const buffer = Buffer.concat([header, pixels]);
        await this.queueWrite(_mapId, () => this.writeResourceAtomic(filePath, buffer));
        if (_liveView) {
            this.onMapDataChanged(_mapId);
        }
    }
}
