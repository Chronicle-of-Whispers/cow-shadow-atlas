import { joinPath, dirName } from '../shared/vault-fs';

const VALID_MAP_ID = /^[A-Za-z0-9_-]+$/;

export interface RegisteredMap
{
    id: string;
    /** Vault-relative path of the `.samap` definition file. */
    filePath: string;
}

/**
 * In-memory registry of all known maps: their id and the vault-relative path of
 * the `.samap` definition file. Pure data + path resolution — no file I/O lives
 * here.
 */
export class MapRegistry
{
    private readonly registeredMaps: RegisteredMap[] = [];

    /** All registered map entries. */
    get all(): readonly RegisteredMap[]
    {
        return this.registeredMaps;
    }

    /**
     * Register a map, replacing any existing entry with the same id. Re-scanning
     * the vault (e.g. after a folder rename) would otherwise create duplicates,
     * and `findById` could then resolve to a stale definition path.
     * Returns null when the id is unusable.
     */
    register(_id: string, _filePath: string): RegisteredMap | null
    {
        // The id is read from a user-editable .samap and becomes a folder name —
        // anything but a plain name could escape the vault (see getResourcePath).
        if (!VALID_MAP_ID.test(String(_id ?? '')))
            return null;
        const existing = this.findById(_id);
        if (existing)
        {
            existing.filePath = _filePath;
            return existing;
        }
        const entry: RegisteredMap = { id: _id, filePath: _filePath };
        this.registeredMaps.push(entry);
        return entry;
    }

    findById(_mapId: string | null | undefined): RegisteredMap | null
    {
        return _mapId ? this.registeredMaps.find((p) => p.id === _mapId) ?? null : null;
    }

    findByPath(_filePath: string | null | undefined): RegisteredMap | null
    {
        return _filePath ? this.registeredMaps.find((p) => p.filePath === _filePath) ?? null : null;
    }

    /** Remove the entry for the given definition path; returns it (or null). */
    remove(_filePath: string): RegisteredMap | null
    {
        const index = this.registeredMaps.findIndex((p) => p.filePath === _filePath);
        if (index === -1) return null;
        const [removed] = this.registeredMaps.splice(index, 1);
        return removed;
    }

    /** Point an existing entry at a new definition path. */
    updatePath(_oldMapPath: string, _newMapPath: string): RegisteredMap | null
    {
        const registeredMap = _oldMapPath ? this.findByPath(_oldMapPath) : null;
        if (registeredMap)
        {
            registeredMap.filePath = _newMapPath;
        }
        return registeredMap;
    }

    /** Vault-relative path of a map's hidden resource folder (.cow-shadow-atlas/<id>). */
    getResourcePath(_mapId: string): string | null
    {
        const registeredMap = this.findById(_mapId);
        if (!registeredMap) return null;
        return joinPath(dirName(registeredMap.filePath), '.cow-shadow-atlas', _mapId);
    }
}
