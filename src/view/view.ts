import { FileView, WorkspaceLeaf, Notice, TFile, Menu } from 'obsidian';

// Side-effect import: registers the <map-viewer> custom element. The bare
// "mapviewer" specifier is aliased to the MapViewer engine source in
// esbuild.config.mjs and bundled into main.js (three.js included).
import 'mapviewer';

import CowShadowAtlas from '../main';
import { MIME_BY_EXT } from '../shared/mime';
import { extName } from '../shared/vault-fs';
import type { MapDefinition } from '../server/map-store';
import type { ServerApi, MapViewerElement } from '../types/types';
import { ServerStorageAdapter } from './server-storage-adapter';
import { ObsidianLinkProvider } from './obsidian-link-provider';
import { LiveBroadcaster } from './live-broadcaster';
import { MapImageCache } from './map-image-cache';


export const VIEW_TYPE_COW_SHADOW_ATLAS_VIEW = 'cow-shadow-atlas-view';


export class View extends FileView {

  private plugin: CowShadowAtlas;
  private mapDefinition: MapDefinition = {};
  /**
   * The embedded <map-viewer>, or null while a placeholder (drop zone / message)
   * is shown instead. Placeholders are plain children of contentEl and are removed
   * with it in teardownViewer(), so they never occupy this field.
   */
  private mapViewerEl: MapViewerElement | null = null;
  private mapImageUrl: string | null = null;
  private currentMapId: string | null = null;
  /** Bounded LRU cache of object URLs for map base images, keyed by map id. */
  private readonly imageCache = new MapImageCache(5);
  /**
   * Monotonic token guarding against concurrent buildViewer() runs (e.g. a drop
   * handler and the samap-ready event both rebuilding). Each call captures the
   * latest value; a run whose token is stale aborts before touching the blob
   * cache or attaching its element, so it can't revoke the live map's blob URL
   * mid-load (which left video maps spinning forever).
   */
  private buildGeneration = 0;
  /** Forwards live cursor / object-transform interactions to the WS broadcast. */
  private readonly broadcaster: LiveBroadcaster;
  /** Bridges object link/description fields to Obsidian pages + markdown rendering. */
  private readonly linkProvider: ObsidianLinkProvider;
  /** The header "share" action icon, highlighted while this view's map is shared. */
  private shareActionEl: HTMLElement | null = null;
  /** The header "live view" action icon, highlighted while live view is active. */
  private liveViewActionEl: HTMLElement | null = null;
  /** Whether this map has live view enabled (changes broadcast automatically). */
  private liveViewEnabled = true;
  /** The header "live pan & zoom" action icon, highlighted while sync is active. */
  private livePanZoomActionEl: HTMLElement | null = null;
  /**
   * Whether the DM's camera pan/zoom is mirrored to player pages. In-memory only
   * (default off, intentionally not persisted and without a plugin setting).
   */
  private livePanZoomEnabled = false;

  constructor(leaf: WorkspaceLeaf, plugin: CowShadowAtlas) {
    super(leaf);
    this.plugin = plugin;
    this.broadcaster = new LiveBroadcaster(
      () => this.plugin.getCowShadowAtlasServer() as ServerApi | null,
      () => this.currentMapId,
      () => this.liveViewEnabled,
      () => this.livePanZoomEnabled,
    );
    this.linkProvider = new ObsidianLinkProvider(
      this.app,
      this,
      () => this.file?.path ?? '',
      (id) => this.plugin.label(id),
    );
  }

  getViewType(): string {
    return VIEW_TYPE_COW_SHADOW_ATLAS_VIEW;
  }

  getDisplayText(): string {
    return this.file ? this.file.basename : '';
  }

  getIcon(): string {
    return 'map';
  }

  /**
   * Populate the pane menu (tab right-click and the ⋮ "more options" button).
   *
   * super.onPaneMenu() is deliberately NOT called: FileView's default entries
   * include "Open in new tab" and "Split right/down", which for a map only create
   * a pane the duplicate-tab guard closes again right away (visible flicker), and
   * Menu exposes no public way to remove single entries.
   *
   * Only the share entry is added here. Obsidian builds the tab's own actions
   * (close, pin, link with tab, move to new window) around this hook, so those
   * are already present and must not be repeated.
   */
  onPaneMenu(menu: Menu, source: string): void {
    // Shares the map with players — never the raw .samap file contents.
    const mapId = this.getMapId();
    if (!mapId) return;
    this.plugin.addShareMenuItemOnce(menu, () => {
      this.shareMapWithPlayers(mapId);
      this.notify(this.plugin.label('mapSharedWithPlayers'));
    });
  }

  /**
   * Live-update the embedded map viewer's UI language. Called by the plugin when
   * the language setting changes so open views switch immediately.
   */
  setMapViewerLanguage(lang: string) {
    const el = this.mapViewerEl;
    if (el) el.language = lang;
  }

  /**
   * Live-update the embedded map viewer's visual theme. Called by the plugin
   * when the "mapStyle" setting changes so open views switch immediately.
   */
  setMapViewerTheme(theme: string) {
    this.mapViewerEl?.setAttribute('theme', theme);
  }

  /**
   * Live-update the embedded map viewer's pin icon set. Called by the plugin
   * when the pin shapes setting changes so open views switch immediately.
   */
  setMapViewerPinShapes() {
    this.mapViewerEl?.setPinShapes(this.plugin.buildPinShapeDefs());
  }

  /**
   * Show transient action feedback as a centered toast inside the map viewer
   * (top of the map area) instead of an Obsidian Notice, which would pop up in
   * the corner and overlap this view's header action buttons. Falls back to a
   * Notice if the viewer element isn't ready yet (e.g. no map loaded).
   */
  private notify(text: string, opts: { color?: string; error?: boolean } = {}) {
    const el = this.mapViewerEl;
    if (el && typeof el.showToast === 'function') {
      el.showToast(text, opts);
    } else {
      new Notice(text);
    }
  }

  /**
   * Share the given map with the player page: make it the active map and push a
   * map-update notification so players receive the latest state immediately
   * (regardless of whether Live View is on). Keeps the share icon highlight in sync.
   */
  private shareMapWithPlayers(mapId: string) {
    this.plugin.setActiveMap(mapId, 'default');
    const srv = this.plugin.getCowShadowAtlasServer();
    if (srv) srv.forceMapUpdate(mapId);
    this.updateShareActionState();
  }

  /**
   * Share a map object's pin popover (its label, description and linked page) as
   * an HTML overlay on the player page. Invoked from the viewer's popover share
   * button via the link-provider bridge.
   */
  private async shareObjectPopover(obj: { objectId?: string; label?: string; description?: string; popoverUrl?: string }) {
    const markdown = await this.linkProvider.buildObjectShareMarkdown(obj);
    if (!markdown.trim()) {
      this.notify(this.plugin.label('shareUnsupportedTab'), { color: '#f59e0b' });
      return;
    }
    const title = obj.label || this.plugin.label('sharedTextBlockTitle');
    await this.plugin.shareObjectPopoverInShadowAtlas(
      markdown,
      title,
      this.file?.path ?? '',
      obj.objectId || title,
    );
    this.notify(this.plugin.label('overlaySharedWithPlayers'));
  }

  /**
   * Toggle the highlight on the header share icon so the DM can see at a glance
   * whether the map currently shown in this view is the one being shared.
   */
  private updateShareActionState() {
    if (!this.shareActionEl) return;
    const srv = this.plugin.getCowShadowAtlasServer();
    const shared = !!srv && !!this.currentMapId && srv.isMapShared(this.currentMapId);
    this.shareActionEl.toggleClass('cow-shadow-atlas-share-active', shared);
  }

  /**
   * Toggle the highlight on the header live view icon to show whether changes
   * are being broadcast automatically (active) or require manual share (inactive).
   */
  private updateLiveViewActionState() {
    if (!this.liveViewActionEl) return;
    this.liveViewActionEl.toggleClass('cow-shadow-atlas-liveview-active', this.liveViewEnabled);
  }

  /**
   * Toggle the highlight on the header live pan & zoom icon to show whether the
   * DM's camera (position + zoom) is being mirrored to player pages.
   */
  private updateLivePanZoomActionState() {
    if (!this.livePanZoomActionEl) return;
    this.livePanZoomActionEl.toggleClass('cow-shadow-atlas-livepanzoom-active', this.livePanZoomEnabled);
  }

  /**
   * Tell player pages whether to follow the DM's camera. When enabling we send
   * the current camera so they snap to it immediately; when disabling we send a
   * deactivation so they restore the camera they had before the live session.
   */
  private broadcastLivePanZoomState() {
    const engine = this.mapViewerEl?.engine;
    const state = this.livePanZoomEnabled ? engine?.getCameraState?.() ?? null : null;
    this.broadcaster.cameraActivation(this.livePanZoomEnabled, state);
  }

  /**
   * Save the live view state to the map definition file so it persists across
   * reloads of the .samap.
   */
  private async saveLiveViewState() {
    if (!this.file || !this.currentMapId) return;
    try {
      // process() re-reads the on-disk definition and writes atomically, so we
      // only change the liveView flag and can't clobber a concurrent update
      // (e.g. a map-image change written by the server) with a stale copy.
      // Match the server's tab-indented .samap formatting.
      let def: MapDefinition = this.mapDefinition;
      await this.app.vault.process(this.file, (content) => {
        def = content ? JSON.parse(content) as MapDefinition : this.mapDefinition;
        def.liveView = this.liveViewEnabled;
        return JSON.stringify(def, null, '\t');
      });
      this.mapDefinition = def;
    } catch (e) {
      console.error('Cow Shadow Atlas: failed to save live view state', e);
    }
  }

  /**
   * Load the live view state from the map definition. Falls back to the plugin's
   * default setting if the map has no explicit state set (e.g. newly created maps).
   */
  private loadLiveViewState() {
    if (this.mapDefinition.liveView !== undefined) {
      this.liveViewEnabled = !!this.mapDefinition.liveView;
    } else {
      this.liveViewEnabled = this.plugin.settings.defaultLiveView;
    }
    this.updateLiveViewActionState();
  }

  /** Id of the map currently shown in this view (null until a .samap is loaded). */
  getMapId(): string | null {
    return this.currentMapId;
  }

  /** Whether live view is enabled for this map (changes broadcast automatically). */
  isLiveViewEnabled(): boolean {
    return this.liveViewEnabled;
  }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass('cow-shadow-atlas-view-content');

    // Header action button: share the currently shown map with the browser
    // player page (http://localhost:8000) over the websocket.
    this.shareActionEl = this.addAction('screen-share', this.plugin.label('shareWithPlayers'), () => {
      const mapId = this.getMapId();
      if (!mapId) {
        this.notify(this.plugin.label('noMapToShare'), { color: '#f59e0b' });
        return;
      }
      this.shareMapWithPlayers(mapId);
      this.notify(this.plugin.label('mapSharedWithPlayers'));
    });
    this.updateShareActionState();

    // Visual separator between Share and Live View. The view-header action bar
    // has no native divider, so insert a thin styled element right after the
    // Share action (the Live View action added below lands after it).
    this.shareActionEl.insertAdjacentElement(
      'afterend',
      createDiv({ cls: 'cow-shadow-atlas-action-separator' }),
    );

    // Header action button: toggle Live Pan & Zoom — mirror the DM's camera
    // (position + zoom) to player pages. Sits to the left of Live View. Default
    // off and never persisted; players restore their own view when it's disabled.
    this.livePanZoomActionEl = this.addAction('move', this.plugin.label('livePanZoom'), () => {
      this.livePanZoomEnabled = !this.livePanZoomEnabled;
      this.updateLivePanZoomActionState();
      this.broadcastLivePanZoomState();
      this.notify(
        this.livePanZoomEnabled
          ? this.plugin.label('livePanZoomEnabled')
          : this.plugin.label('livePanZoomDisabled'),
        { color: this.livePanZoomEnabled ? '#3b82f6' : '#94a3b8' },
      );
    });
    this.updateLivePanZoomActionState();

    // Visual separator between Live Pan & Zoom and Live View.
    this.livePanZoomActionEl.insertAdjacentElement(
      'afterend',
      createDiv({ cls: 'cow-shadow-atlas-action-separator' }),
    );

    // Header action button: toggle Live View for this map (whether changes
    // automatically broadcast to players or require manual share clicks).
    this.liveViewActionEl = this.addAction('play-circle', this.plugin.label('liveView'), () => {
      this.liveViewEnabled = !this.liveViewEnabled;
      this.updateLiveViewActionState();
      void this.saveLiveViewState();
      // (Re)enabling Live View re-shares the current map so players receive the
      // latest state immediately. Toggling Live View off then on otherwise left
      // players on the previously shared (now stale) map.
      if (this.liveViewEnabled) {
        const mapId = this.getMapId();
        if (mapId) void this.shareMapWithPlayers(mapId);
      }
      this.notify(
        this.liveViewEnabled
          ? this.plugin.label('liveViewEnabled')
          : this.plugin.label('liveViewDisabled'),
        { color: this.liveViewEnabled ? '#10b981' : '#94a3b8' },
      );
    });
    this.updateLiveViewActionState();

    // Keep the share icon's highlight in sync whenever the shared map changes
    // (this view, another view, or an unshare elsewhere).
    this.registerEvent(
      this.app.workspace.on('cow-shadow-atlas-samap-shared', () => {
        this.updateShareActionState();
      })
    );

    // Drop cached stylesheet copies when the user switches theme or edits a
    // snippet so newly opened popovers pick up the new look.
    this.registerEvent(
      this.app.workspace.on('css-change', () => this.linkProvider.invalidateThemeCache()),
    );

    // A map image dropped onto an external page (or this view) may become ready
    // after an async file write elsewhere. Rebuild when our map signals ready.
    this.registerEvent(
      this.app.workspace.on('cow-shadow-atlas-samap-ready', (_data) => {
        if (this.currentMapId && _data?.id === this.currentMapId) {
          void (async () => {
            await this.reloadDefinition();
            if (!this.mapViewerEl || !this.mapImageUrl) await this.buildViewer();
          })();
        }
      })
    );
  }

  // FileView lifecycle: called whenever a .samap file is loaded into this leaf.
  async onLoadFile(_file: TFile) {
    // The tab already exists at this point, so a duplicate is resolved after the
    // fact: activate the tab that already shows this file and close this one.
    const existing = this.app.workspace
      .getLeavesOfType(VIEW_TYPE_COW_SHADOW_ATLAS_VIEW)
      .find((leaf) => leaf !== this.leaf && (leaf.view as FileView).file?.path === _file.path);
    if (existing) {
      const sameWindow = existing.getContainer().win === this.leaf.getContainer().win;
      if (sameWindow) {
        // Same window → keep the existing tab and discard this duplicate.
        void this.app.workspace.revealLeaf(existing);
        // Defer detaching this leaf until the current open settles to avoid
        // re-entrancy issues while Obsidian is still loading the file.
        const duplicateLeaf = this.leaf;
        window.setTimeout(() => duplicateLeaf.detach(), 0);
        return;
      }
      // Different window → "Open in new window" (e.g. second monitor): keep this
      // new window and close the old tab so only one instance remains, then load
      // the map here as usual.
      const oldLeaf = existing;
      window.setTimeout(() => oldLeaf.detach(), 0);
    }

    await this.reloadDefinition();
    this.loadLiveViewState();
    await this.buildViewer();
    this.updateShareActionState();
  }

  /**
   * Re-read this view's .samap from disk and rebuild the viewer. Used when the
   * file's contents changed underneath an already-open view — e.g. right after
   * "Make a copy", when the plugin rewrites the copy's map id to a fresh one and
   * the view must switch its storage to the new id (otherwise edits would still
   * be saved against the original map's id).
   */
  async reloadFromDisk() {
    await this.reloadDefinition();
    this.loadLiveViewState();
    await this.buildViewer();
    this.updateShareActionState();
  }

  async onUnloadFile(_file: TFile) {
    this.teardownViewer();
  }

  async onClose() {
    this.teardownViewer();
    // Revoke every cached object URL now that the view is going away.
    this.imageCache.clear();
  }

  private async reloadDefinition() {
    if (!this.file) {
      this.mapDefinition = {};
      this.currentMapId = null;
      return;
    }
    let content = '';
    try {
      content = await this.app.vault.read(this.file);
    } catch (e) {
      // File deleted/unreadable underneath the open view — buildViewer() then
      // reports the missing id as "invalid map file" instead of rejecting.
      console.error(`Cow Shadow Atlas: failed to read map definition '${this.file.path}'`, e);
    }
    try {
      this.mapDefinition = content ? JSON.parse(content) as MapDefinition : {};
    } catch (e) {
      // A corrupt/half-written .samap must not leave the view in a broken state;
      // buildViewer() reports the missing id as "invalid map file".
      console.error(`Cow Shadow Atlas: failed to parse map definition '${this.file.path}'`, e);
      this.mapDefinition = {};
    }
    this.currentMapId = this.mapDefinition?.id ?? null;
  }

  private async buildViewer() {
    // Supersede any in-flight build so its async tail (blob creation / element
    // attach) aborts instead of fighting this one for the blob cache.
    const gen = ++this.buildGeneration;
    this.teardownViewer();

    const id = this.currentMapId;
    if (!id) {
      this.showMessage(this.plugin.label('invalidMapFile'));
      return;
    }

    const server = this.plugin.getCowShadowAtlasServer() as ServerApi | null;
    if (!server) {
      this.showMessage(this.plugin.label('serverNotReady'));
      return;
    }

    // The mime is derived from the file the server serves, so the media-type
    // handed to the engine matches the bytes. Available even on a cache hit
    // (without reading the image buffer).
    const servedFile = (await server.getMapImageFile?.(id)) ?? this.mapDefinition?.map?.file ?? '';
    const ext = extName(servedFile).toLowerCase();
    const mime = (MIME_BY_EXT as Record<string, string>)[ext] ?? 'image/jpeg';

    // Try the blob cache first: if we already created a URL for this map's image
    // and the image hasn't changed (same mtime), reuse it without touching disk.
    const mtime = (await server.getMapImageMtime?.(id)) || 0;
    // A newer build started while we awaited — bail before touching the cache so
    // we don't revoke the blob URL the newer build is already loading.
    if (gen !== this.buildGeneration) return;
    const imgKey = mtime ? String(mtime) : '';
    const cachedUrl = imgKey ? this.imageCache.get(id, imgKey) : null;
    if (cachedUrl) {
      this.mapImageUrl = cachedUrl;
    } else {
      // No base map image yet → offer the drop-to-set-map flow.
      const imgBuffer = await server.getMapImage(id);
      if (gen !== this.buildGeneration) return;
      if (!imgBuffer) {
        this.showDropTarget();
        return;
      }
      const blob = new Blob([imgBuffer], { type: mime });
      const url = URL.createObjectURL(blob);
      this.imageCache.set(id, url, imgKey || String(Date.now()));
      this.mapImageUrl = url;
    }

    const el = createEl('map-viewer' as keyof HTMLElementTagNameMap) as MapViewerElement;
    el.addClass('cow-shadow-atlas-map-viewer');
    el.setAttribute('lang', this.plugin.getViewerLanguage());
    el.setAttribute('theme', this.plugin.getViewerTheme());
    el.setAttribute('storage-key', id);
    // Blob URLs carry no file extension, so the engine cannot sniff video vs
    // image from the URL — tell it explicitly which media type to expect.
    el.setAttribute('media-type', mime.startsWith('video/') ? 'video' : 'image');

    // The storage adapter must be attached before the element connects so the
    // engine auto-loads the persisted fog + object data during boot.
    el.setStorageAdapter(new ServerStorageAdapter(server, id, () => this.liveViewEnabled));

    // Push the user-configured pin icon set (built-ins + any custom uploads)
    // so the object property panel's pin picker matches the settings.
    el.setPinShapes(this.plugin.buildPinShapeDefs());

    // Bridge the object's "Popover link" and "Obsidian link" fields to the
    // vault: provide autocomplete suggestions (pages/headings, or any file)
    // and a way to open each link.
    el.setLinkProvider({
      getSuggestions: (query: string) => this.linkProvider.getSuggestions(query),
      openLink: (value: string) => {
        const result = this.linkProvider.openLink(value);
        if (!result.ok && result.emptyLabel) new Notice(result.emptyLabel);
      },
      getFileSuggestions: (query: string) => this.linkProvider.getFileSuggestions(query),
      openFileLink: (value: string) => {
        const result = this.linkProvider.openFileLink(value);
        if (!result.ok && result.emptyLabel) new Notice(result.emptyLabel);
      },
      renderLink: (value: string, targetEl: HTMLElement) => this.linkProvider.renderLink(value, targetEl),
      renderMarkdown: (text: string, targetEl: HTMLElement) => this.linkProvider.renderMarkdown(text, targetEl),
      applyMarkdownTheme: (root: ShadowRoot, content: HTMLElement) => this.linkProvider.applyMarkdownTheme(root, content),
      shareObject: (obj) => this.shareObjectPopover(obj),
    });

    el.setAttribute('src', this.mapImageUrl);

    // Forward the DM's live cursor and in-progress object transforms to the WS
    // broadcast so player pages mirror them in real-time. Throttling lives in the
    // broadcaster; object transforms are additionally gated by Live View.
    el.addEventListener('livecursor-change', (e: CustomEvent<{ active: boolean; size?: number; color?: string }>) => this.broadcaster.cursorChange(e.detail));
    el.addEventListener('livecursor-move', (e: CustomEvent<{ worldX: number; worldY: number }>) => this.broadcaster.cursorMove(e.detail));
    el.addEventListener('object-transform', (e: CustomEvent<Record<string, unknown>>) => this.broadcaster.objectTransform(e.detail));
    // Forward live video playback state (play/pause/seek/loop) so players mirror
    // the DM's video objects in real time.
    el.addEventListener('video-state', (e: CustomEvent<Record<string, unknown>>) => this.broadcaster.videoState(e.detail));
    // Mirror the DM's camera pan/zoom to players while Live Pan & Zoom is on.
    el.addEventListener('view-changed', (e: CustomEvent<{ x: number; y: number; zoom: number }>) => this.broadcaster.cameraSync(e.detail));
    // If Live Pan & Zoom is already on (e.g. switching maps), re-send activation
    // once the new engine is ready so players follow this map's camera too.
    el.addEventListener('map-ready', () => {
      if (this.livePanZoomEnabled) this.broadcastLivePanZoomState();
    }, { once: true });
    // The user replaced the map's background image/video from within the
    // viewer (Map properties → Change map). The viewer only swaps its own blob
    // URL in-memory; persist the new file into the map's resource folder and
    // update the .samap definition the same way the initial drop-to-set flow
    // does, otherwise the change is lost on the next reload/restart.
    el.addEventListener('map-image-change', (e: CustomEvent<{ file?: File }>) => {
      const file = e.detail?.file;
      if (!file || !this.currentMapId) return;
      void (async () => {
        try {
          const data = [await file.arrayBuffer()];
          await this.plugin.fileDropped(this.currentMapId, 0, file.name, data);
          await this.reloadDefinition();
        } catch (err) {
          console.error('Cow Shadow Atlas: failed to apply the replaced map image', err);
          new Notice(this.plugin.label('mapImageSetFailed'));
        }
      })();
    });

    // Final supersede check: if a newer build started while we were setting up,
    // drop this element instead of attaching it (which would start loading its
    // blob and then get torn down by the newer build mid-load).
    if (gen !== this.buildGeneration) return;

    this.contentEl.appendChild(el);
    this.mapViewerEl = el;
    this.renderShareInfo(server);
  }

  /**
   * Show the LAN address (IP:port) players connect to, as a small pill anchored
   * next to the layer menu at the bottom-left of the map view.
   */
  private renderShareInfo(server: ServerApi) {
    try {
      const info = server?.getShareInfo?.();
      if (!info) return;
      const pill = this.contentEl.createDiv({ cls: 'cow-shadow-atlas-share-info' });
      pill.createSpan({ cls: 'cow-shadow-atlas-share-dot' });
      pill.createSpan({ text: `${info.ip}:${info.port}`, cls: 'cow-shadow-atlas-share-addr' });
      pill.setAttr('title', `${this.plugin.label('shareInfoTooltip')}: ${info.url}`);
    } catch { /* non-fatal — just skip the badge */ }
  }

  /** Full-pane drop zone shown when a map has no base image yet. */
  private showDropTarget() {
    const zone = this.contentEl.createDiv({ cls: 'cow-shadow-atlas-drop-zone' });
    zone.setText(this.plugin.label('dropMapImageHint'));

    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      zone.addClass('is-dragover');
    });
    zone.addEventListener('dragleave', () => zone.removeClass('is-dragover'));
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      zone.removeClass('is-dragover');
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      if (!file.type.startsWith('image/') && !file.type.startsWith('video/')) {
        new Notice(this.plugin.label('onlyImageOrVideoAllowed'));
        return;
      }
      void (async () => {
        try {
          const data = [await file.arrayBuffer()];
          await this.plugin.fileDropped(this.currentMapId, 0, file.name, data);
          await this.reloadDefinition();
          await this.buildViewer();
        } catch (err) {
          console.error('Cow Shadow Atlas: failed to set the dropped map image', err);
          new Notice(this.plugin.label('mapImageSetFailed'));
        }
      })();
    });
  }

  private showMessage(text: string) {
    const el = this.contentEl.createDiv({ cls: 'cow-shadow-atlas-message' });
    el.setText(text);
  }

  private teardownViewer() {
    // If a Live Pan & Zoom session is active, release the current map's players
    // (restore their own view) and clear the server's stored "active" state so it
    // can't keep locking late-joining players. The toggle itself stays on — the
    // new map re-activates from its map-ready handler.
    if (this.livePanZoomEnabled) {
      this.broadcaster.cameraActivation(false, null);
    }
    // Cancel any pending broadcast timers so their closures don't fire after the
    // viewer element has been removed.
    this.broadcaster.dispose();
    // NOTE: don't revoke mapImageUrl here — it's owned by imageCache and reused
    // across map switches. Cached URLs are revoked in onClose / on eviction.
    this.mapImageUrl = null;
    this.mapViewerEl = null;
    this.contentEl.empty();
  }

  getViewData(): string {
    return '';
  }

  setViewData(_data: string, _clear: boolean): void {}

  clear(): void {}
}