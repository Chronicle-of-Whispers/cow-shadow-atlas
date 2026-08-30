import { ItemView, Notice, WorkspaceLeaf, setIcon } from 'obsidian';
import type CowShadowAtlas from '../main';

export const VIEW_TYPE_COW_SHADOW_ATLAS_SHARE_DOCK = 'cow-shadow-atlas-share-dock';

export type DockTab = 'maps' | 'overlays';

export class ShareDockView extends ItemView {
  private plugin: CowShadowAtlas;
  // Object URL backing the current shared-video element, revoked on re-render/close.
  private videoObjectUrl: string | null = null;
  private activeTab: DockTab = 'maps';

  constructor(leaf: WorkspaceLeaf, plugin: CowShadowAtlas) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_COW_SHADOW_ATLAS_SHARE_DOCK;
  }

  getDisplayText(): string {
    return this.plugin.label('shareDockTitle');
  }

  getIcon(): string {
    return 'screen-share';
  }

  async onOpen() {
    this.render();
    this.registerEvent(
      this.app.workspace.on('cow-shadow-atlas-overlay-share-changed', () => this.render()),
    );
    this.registerEvent(
      this.app.workspace.on('cow-shadow-atlas-map-share-changed', () => this.render()),
    );
  }

  async onClose() {
    this.revokeVideoUrl();
  }

  /** Switch the dock to the given tab and re-render (used to jump to the relevant tab on share). */
  setActiveTab(tab: DockTab) {
    this.activeTab = tab;
    this.render();
  }

  /**
   * Tear down the current master video element: detach the playback sync first
   * (a video removed from the DOM keeps "playing", so its sync would go on
   * broadcasting a frozen state), then release the object URL.
   */
  private revokeVideoUrl() {
    this.plugin.detachMasterVideoSync();
    if (this.videoObjectUrl) {
      URL.revokeObjectURL(this.videoObjectUrl);
      this.videoObjectUrl = null;
    }
  }

  /** Small square icon button used throughout the dock. */
  private iconButton(
    parent: HTMLElement,
    icon: string,
    tooltip: string,
    onClick: () => void | Promise<void>,
    opts: { active?: boolean } = {},
  ): HTMLButtonElement {
    const btn = parent.createEl('button', { cls: 'cow-shadow-atlas-dock-btn' });
    if (opts.active) btn.addClass('is-active');
    btn.setAttribute('aria-label', tooltip);
    btn.setAttribute('title', tooltip);
    setIcon(btn, icon);
    btn.addEventListener('click', (evt) => {
      evt.preventDefault();
      void onClick();
    });
    return btn;
  }

  render() {
    const root = this.contentEl;
    // Free the previous shared-video object URL before rebuilding the DOM.
    this.revokeVideoUrl();
    root.empty();
    root.addClass('cow-shadow-atlas-share-dock');

    this.renderShareAddress(root);

    const tabs = root.createDiv({ cls: 'cow-shadow-atlas-dock-tabs' });
    const mapsTab = tabs.createEl('button', {
      cls: 'cow-shadow-atlas-dock-tab',
      text: this.plugin.label('shareDockTabMaps'),
    });
    const overlaysTab = tabs.createEl('button', {
      cls: 'cow-shadow-atlas-dock-tab',
      text: this.plugin.label('shareDockTabOverlays'),
    });
    mapsTab.toggleClass('is-active', this.activeTab === 'maps');
    overlaysTab.toggleClass('is-active', this.activeTab === 'overlays');
    mapsTab.addEventListener('click', () => { this.activeTab = 'maps'; this.render(); });
    overlaysTab.addEventListener('click', () => { this.activeTab = 'overlays'; this.render(); });

    const body = root.createDiv({ cls: 'cow-shadow-atlas-dock-body' });
    if (this.activeTab === 'maps') this.renderMapsTab(body);
    else this.renderOverlaysTab(body);
  }

  /**
   * Compact address pill at the top of the dock showing the LAN address
   * (ip:port) players connect to. Click copies the full URL to the clipboard.
   * Rendered subtly (muted, single line) and hidden when the server isn't bound.
   */
  private renderShareAddress(root: HTMLElement) {
    const info = this.plugin.getCowShadowAtlasServer()?.getShareInfo?.();
    if (!info) return;
    const bar = root.createDiv({ cls: 'cow-shadow-atlas-dock-address' });
    bar.setAttribute('title', `${this.plugin.label('shareInfoTooltip')}: ${info.url}`);
    bar.setAttribute('aria-label', `${this.plugin.label('shareInfoTooltip')}: ${info.url}`);
    const icon = bar.createSpan({ cls: 'cow-shadow-atlas-dock-address-icon' });
    setIcon(icon, 'wifi');
    bar.createSpan({ cls: 'cow-shadow-atlas-dock-address-text', text: `${info.ip}:${info.port}` });
    const copyIcon = bar.createSpan({ cls: 'cow-shadow-atlas-dock-address-copy' });
    setIcon(copyIcon, 'copy');
    bar.addEventListener('click', () => {
      void navigator.clipboard.writeText(info.url)
        .then(() => { new Notice(this.plugin.label('shareDockAddressCopied')); })
        .catch(() => { /* clipboard unavailable */ });
    });
  }

  private renderMapsTab(root: HTMLElement) {
    const current = this.plugin.getCurrentSharedMap();
    const history = this.plugin.getMapShareHistory();

    root.createEl('h3', { text: this.plugin.label('shareDockCurrent') });
    if (!current) {
      root.createDiv({ cls: 'cow-shadow-atlas-share-dock-empty', text: this.plugin.label('shareDockNoMapShared') });
    } else {
      const card = root.createDiv({ cls: 'cow-shadow-atlas-share-dock-card is-current' });
      const head = card.createDiv({ cls: 'cow-shadow-atlas-share-dock-head' });
      const info = head.createDiv({ cls: 'cow-shadow-atlas-share-dock-info' });
      info.createDiv({ cls: 'cow-shadow-atlas-share-dock-title', text: current.title });
      if (current.fileName && current.fileName !== current.title) {
        info.createDiv({ cls: 'cow-shadow-atlas-share-dock-file', text: current.fileName });
      }
      const actions = head.createDiv({ cls: 'cow-shadow-atlas-dock-actions' });
      this.iconButton(actions, 'navigation', this.plugin.label('shareDockGoto'), () => this.plugin.gotoSharedMap(current.mapId));
      this.iconButton(actions, 'refresh-cw', this.plugin.label('shareDockReshare'), () => this.plugin.reshareMap(current.mapId));
      this.iconButton(actions, 'x', this.plugin.label('shareDockUnshareMap'), () => this.plugin.unshareMap());
    }

    root.createEl('h3', { text: this.plugin.label('shareDockHistory') });
    if (history.length === 0) {
      root.createDiv({ cls: 'cow-shadow-atlas-share-dock-empty', text: this.plugin.label('shareDockNoHistory') });
      return;
    }
    for (const entry of history) {
      const card = root.createDiv({ cls: 'cow-shadow-atlas-share-dock-card' });
      const head = card.createDiv({ cls: 'cow-shadow-atlas-share-dock-head' });
      const info = head.createDiv({ cls: 'cow-shadow-atlas-share-dock-info' });
      info.createDiv({ cls: 'cow-shadow-atlas-share-dock-title', text: entry.title });
      if (entry.fileName && entry.fileName !== entry.title) {
        info.createDiv({ cls: 'cow-shadow-atlas-share-dock-file', text: entry.fileName });
      }
      info.createDiv({ cls: 'cow-shadow-atlas-share-dock-meta', text: new Date(entry.createdAt).toLocaleTimeString() });
      const actions = head.createDiv({ cls: 'cow-shadow-atlas-dock-actions' });
      this.iconButton(actions, 'navigation', this.plugin.label('shareDockGoto'), () => this.plugin.gotoSharedMap(entry.mapId));
      this.iconButton(actions, 'refresh-cw', this.plugin.label('shareDockReshare'), () => this.plugin.reshareMap(entry.mapId));
      this.iconButton(actions, 'trash-2', this.plugin.label('shareDockDeleteEntry'), () => this.plugin.deleteMapHistoryEntry(entry.mapId));
    }
  }

  private renderOverlaysTab(root: HTMLElement) {
    const current = this.plugin.getCurrentOverlayShare();
    const history = this.plugin.getOverlayShareHistory();

    root.createEl('h3', { text: this.plugin.label('shareDockCurrent') });
    if (!current) {
      root.createDiv({ cls: 'cow-shadow-atlas-share-dock-empty', text: this.plugin.label('shareDockNothingShared') });
    } else {
      const card = root.createDiv({ cls: 'cow-shadow-atlas-share-dock-card is-current' });

      const head = card.createDiv({ cls: 'cow-shadow-atlas-share-dock-head' });
      const info = head.createDiv({ cls: 'cow-shadow-atlas-share-dock-info' });
      info.createDiv({ cls: 'cow-shadow-atlas-share-dock-title', text: current.title });
      if (current.fileName && current.fileName !== current.title) {
        info.createDiv({ cls: 'cow-shadow-atlas-share-dock-file', text: current.fileName });
      }
      info.createSpan({ cls: 'cow-shadow-atlas-share-dock-badge', text: current.kind.toUpperCase() });

      const actions = head.createDiv({ cls: 'cow-shadow-atlas-dock-actions' });
      this.iconButton(actions, 'navigation', this.plugin.label('shareDockGoto'), () => this.plugin.gotoOverlaySource(current));
      this.iconButton(actions, 'refresh-cw', this.plugin.label('shareDockReshare'), () => this.plugin.reshareOverlay(current.id));
      this.iconButton(actions, 'x', this.plugin.label('shareDockCloseCurrent'), () => this.plugin.closeOverlayShare());

      // The shared video is shown here with native controls and acts as the
      // playback master: the DM's play/pause/seek drives the player overlay.
      // Only mounted while this tab is visible — switching to the Maps tab
      // tears the element down; returning here rebuilds it from the asset.
      if (current.kind === 'video' && current.asset) {
        const wrap = card.createDiv({ cls: 'cow-shadow-atlas-dock-video' });
        const video = wrap.createEl('video');
        video.controls = true;
        video.preload = 'metadata';
        video.playsInline = true;
        this.videoObjectUrl = URL.createObjectURL(new Blob([current.asset.data], { type: current.asset.mimeType }));
        video.src = this.videoObjectUrl;
        this.plugin.attachMasterVideoSync(video);
      }
    }

    root.createEl('h3', { text: this.plugin.label('shareDockHistory') });
    if (history.length === 0) {
      root.createDiv({ cls: 'cow-shadow-atlas-share-dock-empty', text: this.plugin.label('shareDockNoHistory') });
      return;
    }
    for (const entry of history) {
      const card = root.createDiv({ cls: 'cow-shadow-atlas-share-dock-card' });
      const head = card.createDiv({ cls: 'cow-shadow-atlas-share-dock-head' });
      const info = head.createDiv({ cls: 'cow-shadow-atlas-share-dock-info' });
      info.createDiv({ cls: 'cow-shadow-atlas-share-dock-title', text: entry.title });
      if (entry.fileName && entry.fileName !== entry.title) {
        info.createDiv({ cls: 'cow-shadow-atlas-share-dock-file', text: entry.fileName });
      }
      info.createDiv({
        cls: 'cow-shadow-atlas-share-dock-meta',
        text: `${entry.kind.toUpperCase()} • ${new Date(entry.createdAt).toLocaleTimeString()}`,
      });
      const actions = head.createDiv({ cls: 'cow-shadow-atlas-dock-actions' });
      this.iconButton(actions, 'navigation', this.plugin.label('shareDockGoto'), () => this.plugin.gotoOverlaySource(entry));
      this.iconButton(actions, 'refresh-cw', this.plugin.label('shareDockReshare'), () => this.plugin.reshareOverlay(entry.id));
      this.iconButton(actions, 'trash-2', this.plugin.label('shareDockDeleteEntry'), () => this.plugin.deleteOverlayHistoryEntry(entry.id));
    }
  }
}
