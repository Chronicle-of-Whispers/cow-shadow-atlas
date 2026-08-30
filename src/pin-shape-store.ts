import { Notice } from 'obsidian';
import { BUILTIN_PIN_SHAPES, BUILTIN_PIN_SHAPE_IDS, svgToColorTemplate } from 'mapviewer-pin-shapes';
import { joinPath, type VaultFs } from './shared/vault-fs';
import type CowShadowAtlas from './main';
import type { PinDefinition } from './main';
import type { PinShapeDef } from './types/types';

// MIME types accepted for user-uploaded pin icons, and the on-disk extension
// each is stored with under `<pluginDir>/pins/`.
const PIN_MIME_EXTENSIONS: Record<string, string> = {
    'image/svg+xml': 'svg',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
};
const PIN_MAX_BYTES = 512 * 1024;

/** The engine's built-in pin set, as persisted in Settings.pinShapes. */
export function defaultPinShapes(): PinDefinition[]
{
    return BUILTIN_PIN_SHAPE_IDS.map((id: string) => ({
        id,
        name: BUILTIN_PIN_SHAPES[id].name,
        nameKey: BUILTIN_PIN_SHAPES[id].nameKey,
        aspect: BUILTIN_PIN_SHAPES[id].aspect,
        builtin: true,
    }));
}

/**
 * Reconcile a persisted pin list with the engine's current built-in table:
 * installs saved before this feature existed have no list at all, and installs
 * saved with an older built-in set are missing any built-ins added since, which
 * are appended here. Sort position and removal of other pins are left untouched.
 * A corrupt/hand-edited list must not throw — that would abort plugin load.
 */
export function reconcilePinShapes(_pinShapes: unknown): PinDefinition[]
{
    const list: PinDefinition[] = Array.isArray(_pinShapes) ? _pinShapes as PinDefinition[] : defaultPinShapes();
    const knownIds = new Set(list.map((p) => p.id));
    for (const id of BUILTIN_PIN_SHAPE_IDS) {
        if (knownIds.has(id)) continue;
        const builtin = BUILTIN_PIN_SHAPES[id];
        list.push({ id, name: builtin.name, nameKey: builtin.nameKey, aspect: builtin.aspect, builtin: true });
    }
    return list;
}

/**
 * Owns the settings-configurable pin icon set: the on-disk uploads under
 * `<pluginDir>/pins/` and the in-memory caches that turn them into something
 * <map-viewer> and the player server can consume.
 *
 * Mutating methods persist Settings but deliberately do not push the change
 * anywhere — the caller decides when to refresh open views and the server.
 */
export class PinShapeStore {

    // Custom pin files resolved to data URLs, keyed by pin id.
    private fileCache = new Map<string, string>();
    // Same population point as fileCache, but for SVG uploads: holds the
    // {{COLOR}}-templated source so custom SVG pins can be tinted like built-ins.
    private svgCache = new Map<string, string>();

    constructor(
        private readonly plugin: CowShadowAtlas,
        /** Resolved lazily: pluginDir is only known part-way through onload(). */
        private readonly pinsDir: () => string,
        private readonly vfs: VaultFs,
    ) {}

    /** Vault-relative folder holding uploaded pin icon files, one per custom PinDefinition. */
    getPinsDir(): string
    {
        return this.pinsDir();
    }

    /**
     * Resolve the persisted PinDefinition list into the full PinShapeDef shape
     * expected by <map-viewer>.setPinShapes(): built-ins are resolved against the
     * engine's own built-in table (inline SVG); custom uploads are read from disk
     * and handed over as a data URL. Any entry whose file is missing/unreadable is
     * skipped rather than failing the whole call.
     */
    buildDefs(): PinShapeDef[]
    {
        const defs: PinShapeDef[] = [];
        for (const pin of this.plugin.settings.pinShapes) {
            if (pin.builtin) {
                const builtin = BUILTIN_PIN_SHAPES[pin.id];
                if (!builtin) continue; // stale id from a removed built-in shape
                defs.push({ id: pin.id, name: builtin.name, nameKey: builtin.nameKey, aspect: builtin.aspect, svg: builtin.svg, builtin: true });
            } else if (pin.file) {
                // SVG uploads are tinted like built-ins; other formats are used as-is.
                const svg = this.svgCache.get(pin.id);
                if (svg) {
                    defs.push({ id: pin.id, name: pin.name, aspect: pin.aspect, svg });
                    continue;
                }
                const dataUrl = this.fileCache.get(pin.id);
                if (dataUrl) defs.push({ id: pin.id, name: pin.name, aspect: pin.aspect, src: dataUrl });
            }
        }
        return defs;
    }

    /**
     * Resolve Settings.pinShapes into the shape expected by Server.setPinShapes():
     * built-ins are passed through as-is; custom SVG uploads get their cached
     * {{COLOR}} template attached (svg), everything else keeps file/mimeType so
     * Server.getPinFilePath() can still serve the raw upload.
     */
    buildServerDefs(): Array<PinDefinition & { svg?: string }>
    {
        return this.plugin.settings.pinShapes.map((pin) => {
            if (pin.builtin) return pin;
            const svg = this.svgCache.get(pin.id);
            return svg ? { ...pin, svg } : pin;
        });
    }

    /**
     * Re-read every custom pin file from disk and refresh the in-memory caches
     * used by buildDefs(). Must be awaited before buildDefs() reflects newly
     * added/changed pin files.
     */
    async refreshCache(): Promise<void>
    {
        const cache = new Map<string, string>();
        const svgCache = new Map<string, string>();
        for (const pin of this.plugin.settings.pinShapes) {
            if (pin.builtin || !pin.file) continue;
            try {
                const filePath = joinPath(this.getPinsDir(), pin.file);
                if (pin.mimeType === 'image/svg+xml') {
                    const text = await this.vfs.readText(filePath);
                    const template = svgToColorTemplate(text);
                    if (template) {
                        svgCache.set(pin.id, template);
                        continue;
                    }
                    // Falls back to the untinted data-URL path below (e.g. sanitization rejected it).
                }
                const data = await this.vfs.readBinary(filePath);
                cache.set(pin.id, `data:${pin.mimeType || 'application/octet-stream'};base64,${data.toString('base64')}`);
            } catch (e) {
                console.error(`Shadow Atlas: failed to read pin icon '${pin.file}'`, e);
            }
        }
        this.fileCache = cache;
        this.svgCache = svgCache;
    }

    /**
     * Validate and store an uploaded pin icon on disk, add it to
     * Settings.pinShapes and persist. Returns the new PinDefinition, or null if
     * the upload was rejected (unsupported type / too large / invalid aspect).
     */
    async addFromBinary(_name: string, _mimeType: string, _data: ArrayBuffer, _aspect: number): Promise<PinDefinition | null>
    {
        const ext = PIN_MIME_EXTENSIONS[_mimeType];
        if (!ext) {
            new Notice(this.plugin.label('settingsPinInvalidType'));
            return null;
        }
        if (_data.byteLength > PIN_MAX_BYTES) {
            new Notice(this.plugin.label('settingsPinTooLarge'));
            return null;
        }
        if (!Number.isFinite(_aspect) || _aspect <= 0) return null;

        const id = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const fileName = `${id}.${ext}`;
        await this.vfs.mkdir(this.getPinsDir());
        await this.vfs.writeBinary(joinPath(this.getPinsDir(), fileName), _data);

        const def: PinDefinition = { id, name: _name, file: fileName, mimeType: _mimeType, aspect: _aspect };
        this.plugin.settings.pinShapes.push(def);
        await this.plugin.saveSettings();
        await this.refreshCache();
        return def;
    }

    /** Remove a pin (built-in or custom) from the settings and delete its file, if any. */
    async remove(_id: string): Promise<void>
    {
        const index = this.plugin.settings.pinShapes.findIndex((p) => p.id === _id);
        if (index === -1) return;
        const [removed] = this.plugin.settings.pinShapes.splice(index, 1);
        if (removed?.file) {
            await this.vfs.remove(joinPath(this.getPinsDir(), removed.file));
        }
        this.fileCache.delete(_id);
        this.svgCache.delete(_id);
        await this.plugin.saveSettings();
    }

    /** Restore the default built-in set (custom uploads are kept on disk but removed from the list). */
    async resetToDefaults(): Promise<void>
    {
        this.plugin.settings.pinShapes = defaultPinShapes();
        await this.plugin.saveSettings();
        await this.refreshCache();
    }
}
