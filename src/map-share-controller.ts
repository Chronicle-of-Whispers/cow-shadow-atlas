import { Notice, TFile, normalizePath } from 'obsidian';
import type CowShadowAtlas from './main';
import type { MapShareEntry, ShareState } from './main';

/**
 * The map currently shared with players on the 'default' target, plus the
 * recent-shares history behind the Share Dock's "Maps" tab.
 *
 * Overlay sharing is handled separately; the two only meet in the plugin's
 * persisted ShareState and in `setActiveMap()`, which closes any active overlay
 * before a map takes over the player view.
 */
export class MapShareController {

    private currentMapId: string | null = null;
    // Full entry for the currently shared map, kept separate from the history so
    // the active share never appears twice (Current + History).
    private current: MapShareEntry | null = null;
    private history: MapShareEntry[] = [];

    constructor(
        private readonly plugin: CowShadowAtlas,
        /** Persist the combined map+overlay share state (owned by the plugin). */
        private readonly persist: () => void,
    ) {}

    /** Id of the map currently shared on the 'default' target, if any. */
    getCurrentMapId(): string | null
    {
        return this.currentMapId;
    }

    getCurrent(): MapShareEntry | null
    {
        return this.current;
    }

    getHistory(): MapShareEntry[]
    {
        return [...this.history];
    }

    /** Share a map with players and record it as the current share. */
    setActive(_mapId: string, _target = 'default')
    {
        this.plugin.getCowShadowAtlasServer()?.setActiveMap(_mapId, _target);
        if (_target !== 'default' || !_mapId) return;
        const { title, fileName } = this.titleForId(_mapId);
        this.record(_mapId, title, fileName);
    }

    /** Stop sharing the current map with players (keeps the share history). */
    unshare()
    {
        this.plugin.getCowShadowAtlasServer()?.setActiveMap('', 'default');
        if (this.current) this.pushHistory(this.current);
        this.current = null;
        this.currentMapId = null;
        this.persist();
        this.notifyChanged();
    }

    /** Remove a single entry from the map share history (does not stop sharing it if it's active). */
    deleteHistoryEntry(_mapId: string)
    {
        this.history = this.history.filter((h) => h.mapId !== _mapId);
        this.persist();
        this.notifyChanged();
    }

    /** Open the .samap file backing a shared map (Share Dock "go to source" button). */
    async gotoSource(_mapId: string)
    {
        const info = this.plugin.getCowShadowAtlasServer()?.getRegisteredMapInformation(_mapId);
        const filePath = info?.filePath ? normalizePath(info.filePath) : '';
        const file = filePath ? this.plugin.app.vault.getAbstractFileByPath(filePath) : null;
        if (!(file instanceof TFile)) {
            new Notice(this.plugin.label('shareDockGotoUnavailable'));
            return;
        }
        await this.plugin.app.workspace.getLeaf(false).openFile(file);
    }

    /**
     * Restore the map half of a persisted ShareState. Silent: no Notice and no
     * forced Share Dock activation, matching a background restore rather than a
     * user-initiated share.
     */
    restore(_state: ShareState)
    {
        this.history = (_state.mapShareHistory || []).map((h) => ({ ...h }));

        const mapId = _state.currentMapId;
        if (mapId && this.plugin.getCowShadowAtlasServer()?.getRegisteredMapInformation(mapId)) {
            this.plugin.getCowShadowAtlasServer()?.setActiveMap(mapId, 'default');
            this.currentMapId = mapId;
            // Prefer the dedicated currentMap snapshot; fall back to a history
            // lookup (state persisted before currentMap existed) or to
            // reconstructing it (older state that only recorded the id).
            this.current = _state.currentMap && _state.currentMap.mapId === mapId
                ? { ..._state.currentMap }
                : this.history.find((h) => h.mapId === mapId)
                    ?? (() => {
                        const { title, fileName } = this.titleForId(mapId);
                        return { mapId, title, fileName, createdAt: Date.now() };
                    })();
            // The active map must never also live in the history list.
            this.history = this.history.filter((h) => h.mapId !== mapId);
        }
        this.notifyChanged();
    }

    /** Derive a display title (basename without extension) + file name for a registered map id. */
    private titleForId(_mapId: string): { title: string; fileName?: string }
    {
        const info = this.plugin.getCowShadowAtlasServer()?.getRegisteredMapInformation(_mapId);
        const fileName = (info?.filePath || '').split('/').pop() || undefined;
        const title = fileName ? fileName.replace(/\.samap$/i, '') : _mapId;
        return { title, fileName };
    }

    /** Move a finished map share into the history. */
    private pushHistory(_entry: MapShareEntry)
    {
        this.history = [_entry, ...this.history.filter((h) => h.mapId !== _entry.mapId)]
            .slice(0, Math.max(1, this.plugin.settings.mapShareHistoryLimit || 5));
    }

    /** Record a map share as the current one, moving the previous one (if any) into the history. */
    private record(_mapId: string, _title: string, _fileName?: string)
    {
        const entry: MapShareEntry = { mapId: _mapId, title: _title, fileName: _fileName, createdAt: Date.now() };
        if (this.current && this.current.mapId !== _mapId) {
            this.pushHistory(this.current);
        }
        this.current = entry;
        this.history = this.history.filter((h) => h.mapId !== _mapId);
        this.currentMapId = _mapId;
        this.persist();
        void this.plugin.activateShareDockView('maps');
        this.notifyChanged();
    }

    private notifyChanged()
    {
        this.plugin.app.workspace.trigger('cow-shadow-atlas-map-share-changed' as any, {});
    }
}
