import { App, HoverParent, HoverPopover, Menu, Notice, Plugin, PluginManifest, WorkspaceLeaf, TFile } from 'obsidian';
import { View, VIEW_TYPE_COW_SHADOW_ATLAS_VIEW } from './view/view';
import { ShareDockView, VIEW_TYPE_COW_SHADOW_ATLAS_SHARE_DOCK, type DockTab } from './view/share-dock-view';
import { InlineShareButtons } from './view/inline-share-buttons';
import { MapFileManager } from './map-file-manager';
import { OverlayShareController } from './overlay-share-controller';
import { MapShareController } from './map-share-controller';
import { CampaignScreen } from './campaign-screen';
import { readLocales, viewerLanguage } from './i18n';
import { MapPreview } from './view/map-preview';
import { Server } from './server/server';
import { SettingTab } from './settings-tab';
import { DEFAULT_PORT_RANGE } from './shared/constants';
import { VaultFs, joinPath } from './shared/vault-fs';
import { PinShapeStore, defaultPinShapes, reconcilePinShapes } from './pin-shape-store';
import type { ServerApi, PinShapeDef } from './types/types';

// User-configurable plugin settings. These control how the local server that
// serves the player view binds to the network.
export type PortMode = 'fixed' | 'range';

// Language used for Cow Shadow Atlas's UI strings and the player page. 'auto' derives the
// language from Obsidian's configured display language.
export type LanguageSetting = 'auto' | 'en-us' | 'de-at';

// Visual style of the embedded map viewer. 'obsidian' pulls colors/font from the
// active Obsidian theme (via CSS variables); 'default' uses the MapViewer engine's
// own fixed dark palette, independent of the Obsidian theme.
export type MapStyleSetting = 'obsidian' | 'default';

// A single layer-template entry. These describe the object layers that are
// created automatically on a brand-new map. The Fog layer is implicit and always
// present; its slot within the stack is stored separately (fogTemplatePosition).
export interface LayerTemplate
{
    // Display name of the layer (also used to derive its id).
    name: string;
    // Whether the layer is visible in the editor.
    visible: boolean;
    // Whether the layer is visible to players (read-only view).
    playerVisible: boolean;
}

// A single pin icon available in the settings/property-panel pin picker.
// Built-ins (`builtin: true`) carry no `file` — their SVG is resolved at
// runtime from the MapViewer engine's own built-in table. User-added pins
// store their uploaded image under `<pluginDir>/pins/<file>` and carry the
// original `mimeType` so it can be served/decoded correctly.
export interface PinDefinition
{
    id: string;
    name: string;
    nameKey?: string;
    builtin?: boolean;
    file?: string;
    mimeType?: string;
    aspect: number;
}

export interface Settings
{
    // UI language. 'auto' follows the Obsidian display language.
    language: LanguageSetting;
    // Visual style of the embedded map viewer. 'obsidian' (default) derives colors
    // and font from the active Obsidian theme; 'default' uses the fixed fallback look.
    mapStyle: MapStyleSetting;
    // Whether to bind a single fixed port or scan a range for the first free one.
    portMode: PortMode;
    // The port used when portMode === 'fixed'.
    fixedPort: number;
    // The inclusive range scanned when portMode === 'range'.
    portRangeStart: number;
    portRangeEnd: number;
    // When true the server binds to 0.0.0.0 (reachable from other devices on the
    // LAN); when false it binds to 127.0.0.1 (this machine only).
    allowLanAccess: boolean;
    // Default Live View state for new maps (true = changes broadcast immediately).
    defaultLiveView: boolean;
    // Object layers automatically created on every new map, ordered front-to-back
    // (index 0 renders on top).
    layerTemplates: LayerTemplate[];
    // Position of the (always present) Fog layer within the combined layer stack.
    // 0 = in front of every template layer; layerTemplates.length = behind them all.
    fogTemplatePosition: number;
    // Whether the Fog layer starts visible on new maps.
    fogTemplateVisible: boolean;
    // How many recent map shares are kept in the Share Dock's map history.
    mapShareHistoryLimit: number;
    // How many recent overlay shares are kept in the Share Dock's overlay history.
    overlayShareHistoryLimit: number;
    // Show a small inline "share" button while hovering reading-mode content.
    showInlineShareButton: boolean;
    // Persisted "what is currently shared" state (active map/overlay + their
    // share histories), restored on the next Obsidian startup so sharing
    // survives a restart. Populated internally; never edited via the settings tab.
    shareState?: ShareState;
    // The ordered, user-configurable set of pin icons available in the object
    // property panel's pin picker. Seeded with the engine's built-in shapes;
    // users may add/remove/reorder entries via the settings tab.
    pinShapes: PinDefinition[];
    // Id of the map shown to players while nothing is shared ('' = waiting text).
    campaignScreenMapId: string;
}

export type OverlayShareKind = 'html' | 'image' | 'video';
export interface OverlayVideoState {
    muted: boolean;
    volume: number;
    playing: boolean;
    currentTime: number;
    progress: number;
}
export interface OverlayShareEntry {
    id: string;
    key: string;
    kind: OverlayShareKind;
    title: string;
    createdAt: number;
    payload: Record<string, unknown>;
    asset?: { mimeType: string; data: ArrayBuffer };
    video?: OverlayVideoState;
    // Source file name (image/video/note), shown as a small line in the Share Dock.
    fileName?: string;
    // Vault-relative path of the source file (file-menu shares) — lets the asset
    // be re-read from the vault if it needs to be re-fetched (reshare after the
    // in-memory `asset` was dropped for persistence, or restored after a restart).
    sourcePath?: string;
    // The original media URL (reading-mode shares) — the fetch-based equivalent
    // of `sourcePath` for content that isn't a vault file.
    srcUrl?: string;
    // Optional heading name within `sourcePath` used by the Share Dock's
    // "go to source" button to scroll straight to the shared section (plain
    // heading text, no leading "#" — resolved via metadataCache, not openLinkText,
    // to avoid the highlight/selection flash a normal link jump would trigger).
    subpath?: string;
}

/** A single entry in the Share Dock's "recent maps" history. */
export interface MapShareEntry {
    mapId: string;
    title: string;
    fileName?: string;
    createdAt: number;
}

/**
 * Persisted snapshot of "what is currently shared" (active map/overlay ids +
 * their share histories), stored on `Settings.shareState` and restored on the
 * next Obsidian startup. Overlay entries are always persisted with `asset`
 * stripped (binary data can't survive JSON serialization); `sourcePath`/`srcUrl`
 * let it be re-fetched on demand (reshare or restore).
 */
export interface ShareState {
    currentMapId: string | null;
    mapShareHistory: MapShareEntry[];
    currentOverlayId: string | null;
    overlayShareHistory: OverlayShareEntry[];
    // Full snapshot of the currently active share (kept separate from the
    // history arrays, which now only ever hold *finished* shares). Falls back
    // to currentMapId/currentOverlayId + history lookup for state persisted
    // by older plugin versions.
    currentMap?: MapShareEntry | null;
    currentOverlay?: OverlayShareEntry | null;
}

const DEFAULT_SETTINGS: Settings = {
    language: 'auto',
    mapStyle: 'obsidian',
    portMode: 'range',
    fixedPort: DEFAULT_PORT_RANGE.start,
    portRangeStart: DEFAULT_PORT_RANGE.start,
    portRangeEnd: DEFAULT_PORT_RANGE.end,
    allowLanAccess: true,
    defaultLiveView: true,
    layerTemplates: [
        { name: 'Tokens', visible: true, playerVisible: true },
    ],
    fogTemplatePosition: 1,
    fogTemplateVisible: true,
    mapShareHistoryLimit: 5,
    overlayShareHistoryLimit: 5,
    showInlineShareButton: true,
    shareState: {
        currentMapId: null,
        mapShareHistory: [],
        currentOverlayId: null,
        overlayShareHistory: [],
        currentMap: null,
        currentOverlay: null,
    },
    pinShapes: defaultPinShapes(),
    campaignScreenMapId: '',
};

export default class CowShadowAtlas extends Plugin 
{
    private locales: Record<string, unknown> = {};
    /** Vault-relative folder of this plugin (e.g. `.obsidian/plugins/cow-shadow-atlas`). */
    private pluginDir = '';
    private cowShadowAtlasServer: Server | null = null;
    public settings: Settings = { ...DEFAULT_SETTINGS };
    // Every file this plugin persists goes through the vault adapter, never node's fs.
    private readonly vaultFs = new VaultFs(this.app.vault.adapter);
    // In-memory cache of custom pins' files, resolved to data URLs.
    private readonly pinShapes = new PinShapeStore(this, () => joinPath(this.pluginDir, 'pins'), this.vaultFs);
    // Sharing non-map content (notes, selections, images, videos) with players.
    private readonly overlayShare = new OverlayShareController(this, () => this.persistShareState());
    // The map currently shared with players, plus its recent-shares history.
    private readonly mapShare = new MapShareController(this, () => this.persistShareState());
    // Reading-mode share icons + their hover highlight frame.
    private inlineShare!: InlineShareButtons;
    // Vault <-> server map registry: registration, create/delete/rename, new-map flow.
    private readonly mapFiles = new MapFileManager(this, (_mapId) => {
        if (this.mapShare.getCurrentMapId() === _mapId) this.unshareMap();
        this.deleteMapHistoryEntry(_mapId);
        if (this.campaignScreen.getMapId() === _mapId) this.campaignScreen.set('');
    });
    private readonly campaignScreen = new CampaignScreen(this);
    // The map preview popover we opened ourselves, so hovering the next link can
    // replace it instead of being blocked by the previous one still closing.
    private samapHoverPopover: { popover: HoverPopover; targetEl: HTMLElement; parent: HoverParent } | null = null;
    // Menus that already carry our share entry. A tab-header right-click hands the
    // same Menu to both View.onPaneMenu and the 'leaf-menu' handler, and Menu
    // exposes no way to inspect its items — so track the instances instead.
    private readonly shareMenusSeen = new WeakSet<Menu>();
    // Renders a .samap's base map image into embeds and link-hover popovers.
    private mapPreview!: MapPreview;

    constructor(_app: App, _manifest: PluginManifest)
    {
        super(_app, _manifest);    
        this.locales = {};   
    }

    getCowShadowAtlasServer()
    {
        return this.cowShadowAtlasServer;
    }
       
    async onload() 
    {        
		this.registerExtensions(['samap'], VIEW_TYPE_COW_SHADOW_ATLAS_VIEW);		
		this.registerView(VIEW_TYPE_COW_SHADOW_ATLAS_VIEW, (leaf: WorkspaceLeaf) => new View(leaf, this));
        this.registerView(VIEW_TYPE_COW_SHADOW_ATLAS_SHARE_DOCK, (leaf: WorkspaceLeaf) => new ShareDockView(leaf, this));
        this.addChild(this.mapFiles);
        this.addChild(this.campaignScreen);
        this.addChild(this.overlayShare);
        this.setupInlineShareButton();
        this.setupMapLinkPreviews();

        // Vault-relative plugin folder; the uploaded pin icons live under it.
        this.pluginDir = joinPath(this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`);

        // load persisted user settings before loading locales / starting the server
        // so the configured language and port/bind options are applied immediately.
        await this.loadSettings();

        // load locales for the configured (or auto-detected) language
        await this.loadLocales();

        // start the vault server                
        this.cowShadowAtlasServer = new Server(this.pluginDir, this.vaultFs, this.locales);
        this.applyServerSettings();
        this.cowShadowAtlasServer.setViewerLanguage(this.getViewerLanguage());
        await this.pinShapes.refreshCache();
        this.cowShadowAtlasServer.setPinShapes(this.pinShapes.buildServerDefs());
        try {
            await this.cowShadowAtlasServer.init();
        } catch (e) {
            // Don't let a failed server bind (e.g. every port in the range is taken)
            // abort the whole plugin load — the rest of the plugin still works, just
            // without live sharing.
            console.error('Shadow Atlas: failed to start the local server', e);
            new Notice(this.label('serverStartFailed'));
        }

        // expose the configuration UI
        this.addSettingTab(new SettingTab(this.app, this));

        // Hide Obsidian's global status bar while a map view is active. The
        // status bar only surfaces note-centric info (word/character counts,
        // cursor position, backlink "Querverweise" count, sync/plugin status)
        // which is meaningless for a .samap and overlaps the map's controls.
        this.registerEvent(
            this.app.workspace.on('active-leaf-change', () => this.updateStatusBarVisibility())
        );
        this.app.workspace.onLayoutReady(() => this.updateStatusBarVisibility());

        // the cowShadowAtlasServer knows which map is currently shared on which destination. Whenever this changes, we have to 
        // inform the views about it because they may do some things with this information
        // The subscription outlives destroy()/init() (restartServer), so it is torn
        // down with the plugin instead.
        this.register(this.cowShadowAtlasServer.on('mapShared', (_data: unknown) => {
            this.app.workspace.trigger('cow-shadow-atlas-samap-shared', _data); 
        }));
        

        // Register every .samap file of the vault once the workspace is ready.
        this.app.workspace.onLayoutReady(async () => {
            // Copy detection stays off until this resolves, so the create events for
            // pre-existing files during startup are skipped.
            await this.mapFiles.registerAllMaps();
            // Re-share whatever map/overlay was active before Obsidian restarted
            // (map ids must be registered first).
            await this.restoreShareState();
            this.campaignScreen.restore();
        });        
                                        
        this.addCommand({
            id: "open-map",
            name: "Open map",
            callback: () => this.activateView(),
        });
        this.addCommand({
            id: "open-share-dock",
            name: "Open share dock",
            callback: () => this.activateShareDockView(),
        });

        // Share the map shown in the active Cow Shadow Atlas view with the browser
        // player page (http://localhost:8000). Players receive the map over the
        // websocket and render it read-only.
        this.addCommand({
            id: "share-current-map",
            name: "Share current map with players",
            checkCallback: (checking: boolean) => {
                const view = this.app.workspace.getActiveViewOfType(View);
                const mapId = view?.getMapId();
                if (!mapId) return false;
                if (!checking) {
                    this.setActiveMap(mapId, 'default');
                    new Notice(this.label('mapSharedWithPlayers'));
                }
                return true;
            },
        });
        this.addCommand({
            id: 'share-active-tab',
            name: 'Share active tab with players',
            callback: async () => this.overlayShare.shareActiveTab(),
        });
    }

	onunload() 
    {
        this.mapPreview?.dispose();
        document.body.classList.remove('cow-shadow-atlas-hide-status-bar');
        void this.cowShadowAtlasServer?.destroy();
    }

    /**
     * Toggle a body class that hides the global status bar whenever the active
     * view is a Cow Shadow Atlas map view.
     */
    private updateStatusBarVisibility()
    {
        const isMap = this.app.workspace.getActiveViewOfType(View) != null;
        document.body.classList.toggle('cow-shadow-atlas-hide-status-bar', isMap);
    }

    async activateView() 
    {
        const leaf = this.app.workspace.getLeaf(false);
        await leaf.setViewState({
            type: VIEW_TYPE_COW_SHADOW_ATLAS_VIEW,
        });
        void this.app.workspace.revealLeaf(leaf);        
    }

    async activateShareDockView(tab?: DockTab)
    {
        const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_COW_SHADOW_ATLAS_SHARE_DOCK);
        const leaf = existing[0] || this.app.workspace.getRightLeaf(false);
        if (!leaf) return;
        // If old runs created duplicate share-dock tabs, collapse them to one.
        if (existing.length > 1) {
            for (let i = 1; i < existing.length; i++) {
                try { existing[i].detach(); } catch { /* ignore */ }
            }
        }
        await leaf.setViewState({
            type: VIEW_TYPE_COW_SHADOW_ATLAS_SHARE_DOCK,
            active: true,
        });
        void this.app.workspace.revealLeaf(leaf);
        if (tab && leaf.view instanceof ShareDockView) {
            leaf.view.setActiveTab(tab);
        }
    }

    /** Adds the share entry to a menu unless it is already there. Returns whether it was added. */
    public addShareMenuItemOnce(_menu: Menu, _onClick: () => Promise<void> | void): boolean
    {
        if (this.shareMenusSeen.has(_menu)) return false;
        this.shareMenusSeen.add(_menu);
        _menu.addItem((item) => {
            item
                .setTitle(this.label('shareInShadowAtlas'))
                .setIcon('screen-share')
                .onClick(_onClick);
        });
        return true;
    }

    private setupInlineShareButton()
    {
        this.inlineShare = new InlineShareButtons(this, (_target, _file) => this.overlayShare.shareInlineReadingElement(_target, _file));
        this.addChild(this.inlineShare);
    }

    // ─────────────────────────────────────────────────────────────────────────
    // .samap link/embed preview: show the base map image instead of just the
    // filename, both for `![[Map.samap]]` embeds in reading mode and for the
    // core Page Preview popover shown while hovering a `[[Map.samap]]` link.
    // ─────────────────────────────────────────────────────────────────────────

    private setupMapLinkPreviews()
    {
        this.mapPreview = new MapPreview(this.app, () => this.getCowShadowAtlasServer() as unknown as ServerApi | null, (id) => this.label(id));

        this.registerMarkdownPostProcessor((el, ctx) => {
            const embeds = el.querySelectorAll<HTMLElement>('.internal-embed[src$=".samap" i]');
            embeds.forEach((embedEl) => {
                const src = embedEl.getAttribute('src') || '';
                const file = this.app.metadataCache.getFirstLinkpathDest(src, ctx.sourcePath);
                if (!(file instanceof TFile) || file.extension !== 'samap') return;
                embedEl.empty();
                embedEl.addClass('cow-shadow-atlas-map-embed');
                embedEl.addEventListener('click', () => {
                    void this.app.workspace.openLinkText(src, ctx.sourcePath, false);
                });
                void this.mapPreview.render(file, embedEl);
            });
        });

        // The core reading view fires 'hover-link' for every internal link
        // regardless of file type; Page Preview has no built-in support for a
        // custom extension like .samap, so we render our own popover for it.
        this.registerEvent(this.app.workspace.on('hover-link', (_data) => {
            void this.handleSamapHoverLink(_data);
        }));
        this.register(() => this.closeSamapHoverPopover());
    }

    private async handleSamapHoverLink(_data: {
        hoverParent?: HoverParent;
        targetEl?: HTMLElement;
        linktext?: string;
        sourcePath?: string;
    })
    {
        if (!_data?.linktext || !_data.hoverParent || !_data.targetEl) return;
        const file = this.app.metadataCache.getFirstLinkpathDest(_data.linktext, _data.sourcePath || '');
        if (!(file instanceof TFile) || file.extension !== 'samap') return;

        const parent = _data.hoverParent;
        const targetEl = _data.targetEl;
        // Already showing (or building) the preview for exactly this link.
        if (this.samapHoverPopover?.targetEl === targetEl) return;

        // Hovering the next link while the previous popover is still closing keeps
        // it on hoverParent — replace our own, but never a foreign (core) popover.
        if (parent.hoverPopover) {
            if (parent.hoverPopover !== this.samapHoverPopover?.popover) return;
            this.closeSamapHoverPopover();
        }

        const popover = new HoverPopover(parent, targetEl);
        popover.hoverEl.addClass('cow-shadow-atlas-link-preview');
        this.samapHoverPopover = { popover, targetEl, parent };
        await this.mapPreview.render(file, popover.hoverEl);
    }

    /** Tear down the map preview popover we opened and release it from its hover parent. */
    private closeSamapHoverPopover()
    {
        const current = this.samapHoverPopover;
        this.samapHoverPopover = null;
        if (!current) return;
        if (current.parent.hoverPopover === current.popover) current.parent.hoverPopover = null;
        current.popover.unload();
        current.popover.hoverEl.remove();
    }

    onInlineShareButtonSettingChanged()
    {
        this.inlineShare.refresh();
    }

    /**
     * Share the assembled markdown of a map object's popover (label + description
     * + linked page) as an HTML overlay. Called from the map viewer's pin popovers
     * via the link-provider bridge.
     */
    async shareObjectPopoverInShadowAtlas(_markdown: string, _title: string, _sourcePath: string, _keyHint: string)
    {
        await this.overlayShare.shareObjectPopover(_markdown, _title, _sourcePath, _keyHint);
    }

    /**
     * Make `_source` the playback master for the current video overlay: its own
     * play/pause/seek/volume changes drive the shared overlay (player view).
     * Called by the Share Dock, which renders the shared video with native
     * controls. Replaces (disposes) any previously attached master.
     */
    attachMasterVideoSync(_source: HTMLVideoElement)
    {
        this.overlayShare.attachMasterVideoSync(_source);
    }

    detachMasterVideoSync()
    {
        this.overlayShare.detachMasterVideoSync();
    }

    /**
     * Persist "what is currently shared" (active map/overlay ids + their share
     * histories) so it survives an Obsidian restart. Overlay entries are stored
     * with their binary `asset` stripped — ArrayBuffers don't survive the JSON
     * round-trip through loadData/saveData, and `sourcePath`/`srcUrl` let the
     * bytes be re-fetched on demand (reshare or the next restore).
     */
    private persistShareState()
    {
        const currentOverlay = this.overlayShare.getCurrent();
        const currentMap = this.mapShare.getCurrent();
        this.settings.shareState = {
            currentMapId: this.mapShare.getCurrentMapId(),
            mapShareHistory: this.mapShare.getHistory().map((h) => ({ ...h })),
            currentOverlayId: currentOverlay?.id ?? null,
            overlayShareHistory: this.overlayShare.getHistory().map((h) => ({ ...h, asset: undefined })),
            currentMap: currentMap ? { ...currentMap } : null,
            currentOverlay: currentOverlay ? { ...currentOverlay, asset: undefined } : null,
        };
        void this.saveSettings();
    }

    getCurrentOverlayShare(): OverlayShareEntry | null
    {
        return this.overlayShare.getCurrent();
    }

    getOverlayShareHistory(): OverlayShareEntry[]
    {
        return this.overlayShare.getHistory();
    }

    async reshareOverlay(_id: string)
    {
        await this.overlayShare.reshare(_id);
    }

    /** Remove a single entry from the overlay share history (does not close the current share). */
    deleteOverlayHistoryEntry(_id: string)
    {
        this.overlayShare.deleteHistoryEntry(_id);
    }

    closeOverlayShare()
    {
        this.overlayShare.close();
    }

    async fileDropped(_id: string | null, _type: number, _filename: string, _data: ArrayBuffer[])
    {
        await this.mapFiles.fileDropped(_id, _type, _filename, _data);
    }

    setActiveMap(_mapId: string, _target = 'default')
    {
        if (this.overlayShare.getCurrent()) {
            // A map-share action explicitly returns players to the map-only view.
            this.closeOverlayShare();
        }
        this.mapShare.setActive(_mapId, _target);
    }

    /** Stop sharing the current map with players (keeps the share history). */
    unshareMap()
    {
        this.mapShare.unshare();
    }

    /** Re-share a map from the history (or the current map) with players. */
    async reshareMap(_mapId: string)
    {
        this.setActiveMap(_mapId, 'default');
    }

    /** Open the .samap file backing a shared map (Share Dock "go to source" button). */
    async gotoSharedMap(_mapId: string)
    {
        await this.mapShare.gotoSource(_mapId);
    }

    /** Open the source note/file of a shared overlay, jumping to its anchor if one was recorded. */
    async gotoOverlaySource(_entry: OverlayShareEntry)
    {
        await this.overlayShare.gotoSource(_entry);
    }

    getCurrentSharedMap(): MapShareEntry | null
    {
        return this.mapShare.getCurrent();
    }

    getMapShareHistory(): MapShareEntry[]
    {
        return this.mapShare.getHistory();
    }

    /** Remove a single entry from the map share history (does not stop sharing it if it's active). */
    deleteMapHistoryEntry(_mapId: string)
    {
        this.mapShare.deleteHistoryEntry(_mapId);
    }

    /**
     * Re-share whatever map/overlay was active before Obsidian restarted, using
     * the state persisted in Settings.shareState. Called once, after map ids
     * have been (re-)registered by MapFileManager.registerAllMaps(). Silent — no Notice,
     * no forced Share Dock activation, matching a background restore rather
     * than a user-initiated share.
     */
    private async restoreShareState()
    {
        const state = this.settings.shareState;
        if (!state) return;
        this.mapShare.restore(state);
        await this.overlayShare.restore(state);
    }


    label(_labelId: string): string 
    {
        return (this.locales[_labelId] as string) || _labelId;        
    }
	
    getLocales() 
    {
        return this.locales;
    }

    // (Re)load the label file for the resolved language into this.locales and push
    // it to the running server so newly served player pages pick up the change.
    async loadLocales()
    {
        this.locales = readLocales(this.settings.language);
        if (this.cowShadowAtlasServer) this.cowShadowAtlasServer.labelData = this.locales;
        this.applyLanguageToOpenViews();
    }

    // The embedded MapViewer element speaks a simple 'de'|'en' language code.
    getViewerLanguage(): string
    {
        return viewerLanguage(this.settings.language);
    }

    // Live-update the language of every open map view so a settings change takes
    // effect immediately without reopening.
    private applyLanguageToOpenViews()
    {
        const lang = this.getViewerLanguage();
        // Push the language to the player server too so open player pages switch live.
        this.cowShadowAtlasServer?.setViewerLanguage(lang);
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_COW_SHADOW_ATLAS_VIEW)) {
            const view = leaf.view;
            if (view instanceof View) view.setMapViewerLanguage(lang);
        }
    }

    // The embedded MapViewer element's `theme` attribute, driven by the
    // "mapStyle" setting.
    getViewerTheme(): string
    {
        return this.settings.mapStyle;
    }

    // Live-update the theme of every open map view so a settings change takes
    // effect immediately without reopening. Player pages are unaffected: they
    // have no Obsidian theme variables to derive from and always use the
    // MapViewer engine's fixed default look.
    applyMapStyleToOpenViews()
    {
        const theme = this.getViewerTheme();
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_COW_SHADOW_ATLAS_VIEW)) {
            const view = leaf.view;
            if (view instanceof View) view.setMapViewerTheme(theme);
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Pin shapes (settings-configurable pin icons)
    // ─────────────────────────────────────────────────────────────────────────

    buildPinShapeDefs(): PinShapeDef[]
    {
        return this.pinShapes.buildDefs();
    }

    async addPinFromBinary(_name: string, _mimeType: string, _data: ArrayBuffer, _aspect: number): Promise<PinDefinition | null>
    {
        return this.pinShapes.addFromBinary(_name, _mimeType, _data, _aspect);
    }

    async removePinShape(_id: string): Promise<void>
    {
        await this.pinShapes.remove(_id);
    }

    async resetPinShapesToDefaults(): Promise<void>
    {
        await this.pinShapes.resetToDefaults();
    }

    // Live-update every open map view's pin icon set, and push it to the local
    // server so open player pages pick up the change too.
    applyPinShapesToOpenViews()
    {
        this.cowShadowAtlasServer?.setPinShapes(this.pinShapes.buildServerDefs());
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_COW_SHADOW_ATLAS_VIEW)) {
            const view = leaf.view;
            if (view instanceof View) view.setMapViewerPinShapes();
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Settings
    // ─────────────────────────────────────────────────────────────────────────

    async loadSettings()
    {
        // `shareHistoryLimit` is the pre-split legacy field, migrated below.
        const data = await this.loadData() as (Partial<Settings> & { shareHistoryLimit?: number }) | null;
        this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
        // Object.assign is shallow: a shareState saved by an older version replaces
        // the default wholesale and would leave fields added since then undefined.
        this.settings.shareState = Object.assign({}, DEFAULT_SETTINGS.shareState, this.settings.shareState);
        // Migrate the old single "shareHistoryLimit" into the two split limits
        // introduced later, for installs that saved settings before the split.
        const legacyLimit = data?.shareHistoryLimit;
        if (legacyLimit != null) {
            if (data?.mapShareHistoryLimit == null) {
                this.settings.mapShareHistoryLimit = legacyLimit;
            }
            if (data?.overlayShareHistoryLimit == null) {
                this.settings.overlayShareHistoryLimit = legacyLimit;
            }
        }

        this.settings.pinShapes = reconcilePinShapes(this.settings.pinShapes);
    }

    async saveSettings()
    {
        await this.saveData(this.settings);
    }

    // Push the current settings into the server instance. Takes effect on the next
    // init()/restart of the server.
    private applyServerSettings()
    {
        if (!this.cowShadowAtlasServer) return;
        const s = this.settings;
        if (s.portMode === 'fixed') {
            this.cowShadowAtlasServer.setPortRange(s.fixedPort, s.fixedPort);
        } else {
            // An end below the start would silently disable the fallback scan in run().
            this.cowShadowAtlasServer.setPortRange(s.portRangeStart, Math.max(s.portRangeStart, s.portRangeEnd));
        }
        this.cowShadowAtlasServer.setBindHost(s.allowLanAccess ? '0.0.0.0' : '127.0.0.1');
    }

    // Stop and restart the local server so changed network settings take effect.
    // Registered maps and the active-share state live on the server instance and
    // are preserved across the restart (only the http/websocket listener is
    // recreated).
    async restartServer()
    {
        if (!this.cowShadowAtlasServer) return;

        try {
            await this.cowShadowAtlasServer.destroy();
        } catch (e) {
            console.error('Shadow Atlas: error stopping the server during restart', e);
        }

        this.applyServerSettings();

        try {
            await this.cowShadowAtlasServer.init();
            const info = this.cowShadowAtlasServer.getShareInfo();
            new Notice(`${this.label('serverRunningAt')} ${info.url}`);
        } catch (e) {
            console.error('Shadow Atlas: failed to restart the local server', e);
            new Notice(this.label('serverStartFailed'));
        }

        // let the open views refresh their share-info pill (port may have changed)
        this.app.workspace.trigger('cow-shadow-atlas-samap-shared', {});
    }

}