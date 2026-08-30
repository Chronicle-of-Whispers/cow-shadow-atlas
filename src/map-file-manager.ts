import { Component, Notice, TFile, TFolder, normalizePath } from 'obsidian';
import type CowShadowAtlas from './main';
import { View, VIEW_TYPE_COW_SHADOW_ATLAS_VIEW } from './view/view';
import { createMapThumbnail } from './view/map-preview';
import { mimeTypeForExtension } from './shared/mime';
import { dirName, extName } from './shared/vault-fs';
import type { MapDefinition, MapObjects } from './server/map-store';

/** The ObjectLayer JSON written as a new map's initial object graph. */
type LayerTemplateData = MapObjects & {
    layerName: string;
    layerDefs: Array<{ id: string; name: string; visible: boolean; locked: boolean; playerVisible: boolean }>;
    objects: never[];
    meta: { fogPosition: number; fogVisible: boolean };
};

/**
 * Keeps the server's map registry in sync with the vault: initial registration,
 * the create/delete/rename vault events, the "New Shadow Atlas map" file-menu
 * entry, and the new-map + dropped-file flows.
 */
export class MapFileManager extends Component {

    // True once the initial registration has run, so the vault 'create' handler
    // ignores the burst of create events fired for already-existing files during
    // startup.
    private layoutReady = false;
    // Paths of .samap files we are creating ourselves (new-map flow). Their
    // 'create' events must be ignored so we don't treat them as copies.
    private readonly creatingMapPaths = new Set<string>();

    constructor(
        private readonly plugin: CowShadowAtlas,
        /** Lets the plugin drop its own share state for a map that was deleted. */
        private readonly onMapDeleted: (_mapId: string) => void,
    ) {
        super();
    }

    onload()
    {
        this.registerNewFileMenu();
        this.registerFileEvents();
    }

    /**
     * Register every .samap of the vault. Copy detection stays disabled until this
     * has run, so the create-event burst during startup is not mistaken for copies.
     */
    async registerAllMaps(): Promise<void>
    {
        const mapDefinitionFiles = this.plugin.app.vault.getFiles().filter((_file) =>
            _file.extension === 'samap'
        );

        // Sequential await (not forEach(async)) so reads actually complete before
        // this method resolves and a malformed .samap file can't take the whole
        // registration down with an unhandled rejection.
        for (const _file of mapDefinitionFiles) {
            try {
                const content = await this.plugin.app.vault.cachedRead(_file);
                const mapDefinitionObject = JSON.parse(content) as MapDefinition;
                const mapId = mapDefinitionObject?.id;
                if (!mapId) {
                    console.warn(`Shadow Atlas: map definition '${_file.path}' has no id — skipped.`);
                    continue;
                }
                if (!this.plugin.getCowShadowAtlasServer()?.registerMap(mapId, _file.path)) {
                    console.warn(`Shadow Atlas: map definition '${_file.path}' could not be registered (unusable id or no server) — skipped.`);
                    continue;
                }
                this.plugin.app.workspace.trigger('cow-shadow-atlas-samap-ready', { id: mapId });
            } catch (e) {
                console.error(`Shadow Atlas: failed to read/parse map definition '${_file.path}':`, e);
            }
        }
        this.layoutReady = true;
    }

    private registerNewFileMenu()
    {
        this.registerEvent(this.plugin.app.workspace.on('file-menu', (_menu, _file) => {
            // only set the new file menu if a folder is selected (standard behavior)
            if (!(_file instanceof TFolder)) return;
            _menu.addItem((item) => {
                item
                    // The section Obsidian's own "New note"/"New folder" entries use for a
                    // folder, so ours groups with them instead of falling into a later one.
                    .setSection('action-primary')
                    .setTitle(this.plugin.label('fileMenuNewShadowAtlasMap'))
                    .setIcon('map')
                    .onClick(async () => {
                        const newFile = await this.createNewMapDefinitionFile(_file.path);
                        if (!newFile) return;
                        await this.plugin.app.workspace.getLeaf(false).openFile(newFile);
                    });
            });
        }));
    }

    private registerFileEvents()
    {
        this.registerEvent(this.plugin.app.vault.on('delete', (_file) => {
            if (!(_file instanceof TFile) || _file.extension !== 'samap') return;
            const server = this.plugin.getCowShadowAtlasServer();
            // Resolve the id while the map is still registered — deleteMap() drops the entry.
            const mapId = server?.getRegisteredMapInformationByPath(_file.path)?.id;
            void server?.deleteMap(_file.path)
                .catch((e: unknown) => console.error(`Shadow Atlas: failed to delete map resources for '${_file.path}':`, e));
            if (mapId) this.onMapDeleted(mapId);
        }));

        // A newly created .samap is most often the result of Obsidian's "Make a
        // copy": the file is duplicated verbatim, so it carries the *same* map id
        // as its source and would therefore share the source's server-side
        // resources (image, fog, objects). Give such copies a fresh id + their own
        // copy of the resources so they become fully independent maps.
        this.registerEvent(this.plugin.app.vault.on('create', (_file) => {
            if (_file instanceof TFile && _file.extension === 'samap') {
                void this.handlePossibleMapCopy(_file);
            }
        }));

        // A renamed/moved .samap file has to be re-pointed on the server: a move to
        // another folder also moves its resource folder, a plain rename only updates
        // the registered path. A renamed *folder* moves every .samap inside it along
        // with its resources, so only the registered paths need rewriting.
        this.registerEvent(this.plugin.app.vault.on('rename', (_file, _oldPath) => {
            if (_file instanceof TFile && _file.extension === 'samap') {
                const server = this.plugin.getCowShadowAtlasServer();
                if (dirName(_file.path) !== dirName(_oldPath))
                    void server?.moveMap(_oldPath, _file.path)
                        .catch((e: unknown) => console.error(`Shadow Atlas: failed to move map resources to '${_file.path}':`, e));
                else
                    server?.updateRegisteredMapPath(_oldPath, _file.path);
            }
            else if (_file instanceof TFolder) {
                this.updateRegisteredMapPathsForRenamedFolder(_file, _oldPath);
            }
        }));
    }

    /**
     * Re-point every registered map that lived inside a renamed folder. The folder
     * (including the hidden .cow-shadow-atlas resource folders) was moved by
     * Obsidian as a whole, so only the registered definition paths are stale —
     * re-reading and re-parsing every .samap of the vault would do the same job at
     * a much higher cost.
     */
    private updateRegisteredMapPathsForRenamedFolder(_folder: TFolder, _oldFolderPath: string)
    {
        const server = this.plugin.getCowShadowAtlasServer();
        if (!server) return;
        const newPrefix = _folder.path + '/';
        for (const file of this.plugin.app.vault.getFiles()) {
            if (file.extension !== 'samap' || !file.path.startsWith(newPrefix)) continue;
            const oldPath = _oldFolderPath + file.path.slice(_folder.path.length);
            server.updateRegisteredMapPath(oldPath, file.path);
        }
    }

    /**
     * Inspect a freshly created .samap file and, if it duplicates an existing
     * map's id (e.g. via Obsidian's "Make a copy"), assign it a brand-new id and
     * give it its own copy of the server-side resources so the two maps no longer
     * share fog / objects / the base image.
     */
    private async handlePossibleMapCopy(_file: TFile)
    {
        // Skip files we are creating ourselves (the new-map flow writes the id via
        // the server) and any create events fired during startup.
        if (!this.layoutReady) return;
        if (this.creatingMapPaths.has(_file.path)) return;

        const server = this.plugin.getCowShadowAtlasServer();
        if (!server) return;

        try {
            const content = await this.plugin.app.vault.read(_file);
            if (!content) return; // empty file – nothing to copy yet

            let def: MapDefinition;
            try { def = JSON.parse(content) as MapDefinition; }
            catch { return; } // not (yet) valid JSON – ignore

            const id = def?.id;
            if (!id) return;

            const existing = server.getRegisteredMapInformation(id);
            if (!existing) {
                // Unknown id (e.g. a map file synced in from elsewhere): just
                // register it under its own id, no collision to resolve.
                server.registerMap(id, _file.path);
                this.plugin.app.workspace.trigger('cow-shadow-atlas-samap-ready', { id });
                return;
            }
            if (existing.filePath === _file.path) return; // already this exact map

            // Collision with another map → this is a copy. Duplicate the source's
            // resources under a fresh id and write that id back into the copy.
            const newId = await server.duplicateMap(id, _file.path);
            // process() re-reads and writes atomically, so a concurrent writer
            // (e.g. the server persisting a map-image change) can't be clobbered.
            await this.plugin.app.vault.process(_file, (_data) => {
                const current = _data ? JSON.parse(_data) as MapDefinition : def;
                current.id = newId;
                return JSON.stringify(current, null, '\t');
            });

            // Obsidian auto-opens the copy, so a view may already be showing it with
            // the *old* id cached in memory (and thus saving edits against the
            // original map). Reload any open view of this file so it picks up the
            // new id and rebuilds its storage adapter.
            for (const leaf of this.plugin.app.workspace.getLeavesOfType(VIEW_TYPE_COW_SHADOW_ATLAS_VIEW)) {
                const view = leaf.view;
                if (view instanceof View && view.file?.path === _file.path) {
                    await view.reloadFromDisk();
                }
            }

            this.plugin.app.workspace.trigger('cow-shadow-atlas-samap-ready', { id: newId });
        } catch (e) {
            console.error(`Shadow Atlas: failed to process copied map '${_file.path}':`, e);
        }
    }

    async createNewMapDefinitionFile(_folder: string)
    {
        // Without the server the map would get no id and stay a permanently
        // unusable, empty .samap file in the vault.
        const server = this.plugin.getCowShadowAtlasServer();
        if (!server) {
            new Notice(this.plugin.label('serverNotReady'));
            return null;
        }
        // The root folder's path is '/'; normalize it (and any empty value) to an
        // empty string so files are created at the vault root without a leading slash.
        const folder = (!_folder || _folder === '/') ? '' : _folder;
        const fileName = await this.getNextUntitledFileName(folder);
        // Mark this path so the 'create' handler doesn't mistake our own new map
        // (whose id the server writes) for a copy.
        this.creatingMapPaths.add(fileName);
        try {
            const newFile = await this.plugin.app.vault.create(fileName, '');
            const mapId = await server.addMap(folder, newFile.basename);
            await this.applyLayerTemplates(mapId);
            return newFile;
        } finally {
            // The vault 'create' event is delivered asynchronously, so the marker
            // must outlive this call — otherwise handlePossibleMapCopy() sees our
            // own new map as a copy.
            window.setTimeout(() => this.creatingMapPaths.delete(fileName), 0);
        }
    }

    /**
     * Write the configured layer templates as the initial object graph
     * (objects.json) for a freshly created map, so the layers defined in the
     * plugin settings are present the first time the map is opened. Does nothing
     * when no templates are configured.
     */
    private async applyLayerTemplates(_mapId: string | undefined): Promise<void>
    {
        if (!_mapId) return;
        const data = this.buildLayerTemplateData();
        if (!data) return;
        // liveView=false: nothing is shared yet for a brand-new map.
        await this.plugin.getCowShadowAtlasServer()?.saveMapObjects(_mapId, data, false);
    }

    /**
     * Translate the layer-template settings into the MapViewer ObjectLayer JSON
     * shape (layerDefs + meta.fogPosition). Returns null when there are no
     * templates configured. layerTemplates are ordered front-to-back (index 0 on
     * top), which matches the ObjectLayer's layerDefs ordering directly.
     */
    private buildLayerTemplateData(): LayerTemplateData | null
    {
        const templates = this.plugin.settings.layerTemplates || [];
        const fogVisible = this.plugin.settings.fogTemplateVisible !== false;
        // Nothing to persist when the defaults already match a brand-new empty map.
        if (templates.length === 0 && fogVisible) return null;

        const usedIds = new Set<string>();
        const layerDefs = templates.map((t) => {
            const name = (t.name || '').trim() || 'Layer';
            const base = name.toLowerCase().replace(/\s+/g, '-') || 'layer';
            let id = base;
            let n = 2;
            while (usedIds.has(id)) id = `${base}-${n++}`;
            usedIds.add(id);
            return {
                id,
                name,
                visible: t.visible !== false,
                locked: false,
                playerVisible: t.playerVisible !== false,
            };
        });

        const fogPosition = Math.max(0, Math.min(this.plugin.settings.fogTemplatePosition ?? layerDefs.length, layerDefs.length));
        return { layerName: 'objects', layerDefs, objects: [], meta: { fogPosition, fogVisible } };
    }

    async getNextUntitledFileName(_parentFolder: string): Promise<string>
    {
        // Joining with node's path would create a path which is not compatible with getAbstractFileByPath.
        const baseFileNameAndFolder = _parentFolder ? _parentFolder + '/Untitled' : 'Untitled';
        let index = 0;

        for (;;)
        {
            let fileName = index > 0 ? `${baseFileNameAndFolder} ${index}.samap` : `${baseFileNameAndFolder}.samap`;
            fileName = normalizePath(fileName);
            if (!this.plugin.app.vault.getAbstractFileByPath(fileName)) return fileName;
            index++;
        }
    }

    async fileDropped(_id: string | null, _type: number, _filename: string, _data: ArrayBuffer[])
    {
        if (!_id) return;
        await this.plugin.getCowShadowAtlasServer()?.addFileToMap(_id, _type, _filename, _data);

        // A map image (type 0) drives the link/embed preview thumbnail too; a
        // failed generation here must not affect the drop itself.
        if (_type === 0) await this.generateMapThumbnail(_id, _filename, _data);

        // inform the views that a new samap file was dropped and is ready for usage
        this.plugin.app.workspace.trigger('cow-shadow-atlas-samap-ready', { id: _id });
    }

    private async generateMapThumbnail(_id: string, _filename: string, _data: ArrayBuffer[])
    {
        try {
            const mime = mimeTypeForExtension(extName(_filename).toLowerCase(), 'image/jpeg');
            const blob = new Blob(_data, { type: mime });
            const thumbnail = await createMapThumbnail(blob);
            if (thumbnail) await this.plugin.getCowShadowAtlasServer()?.saveMapThumbnail(_id, thumbnail);
        } catch (e) {
            console.error('Shadow Atlas: failed to generate the map thumbnail', e);
        }
    }
}
