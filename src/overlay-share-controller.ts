import { Component, FileView, MarkdownRenderer, MarkdownView, Menu, Notice, TFile, WorkspaceLeaf, normalizePath } from 'obsidian';
import type CowShadowAtlas from './main';
import type { OverlayShareEntry, OverlayVideoState, ShareState } from './main';
import type { ServerApi } from './types/types';
import { MasterVideoSync } from './view/master-video-sync';
import { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, mimeTypeForExtension } from './shared/mime';

// Fallback "share as text" path of shareFile(): only these extensions are read
// as UTF-8, and only up to this size. Prevents a binary tab (PDF, zip, …) from
// being decoded as text and broadcast as a huge code block.
const TEXT_SHARE_EXTENSIONS = ['txt', 'text', 'log', 'json', 'jsonc', 'csv', 'tsv', 'xml', 'yml', 'yaml', 'ini', 'toml', 'js', 'ts', 'css', 'html', 'svg'];
const TEXT_SHARE_MAX_BYTES = 256 * 1024;

/**
 * Everything about sharing non-map content (notes, selections, images, videos)
 * with the player page: the context-menu entry points that turn a piece of
 * Obsidian content into an overlay, the active overlay + its history, and the
 * master-video sync that lets the Share Dock drive playback.
 *
 * Map sharing is deliberately *not* handled here — the two only meet in the
 * plugin's persisted ShareState and in `shareFile()`, which hands a .samap
 * straight back to the plugin.
 */
export class OverlayShareController extends Component {

    private current: OverlayShareEntry | null = null;
    private history: OverlayShareEntry[] = [];
    // When the current overlay is a video, this keeps the Share Dock's <video>
    // element as the playback "master": its play/pause/seek/volume events drive
    // the shared overlay state.
    private masterVideoSync: MasterVideoSync | null = null;

    constructor(
        private readonly plugin: CowShadowAtlas,
        /** Persist the combined map+overlay share state (owned by the plugin). */
        private readonly persist: () => void,
    ) {
        super();
    }

    onload()
    {
        this.registerShareMenus();
    }

    onunload()
    {
        this.disposeMasterVideoSync();
    }

    private get server(): ServerApi | null
    {
        return this.plugin.getCowShadowAtlasServer() as unknown as ServerApi | null;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Entry points: turning Obsidian content into an overlay
    // ─────────────────────────────────────────────────────────────────────────

    private registerShareMenus()
    {
        this.registerEvent(this.plugin.app.workspace.on('file-menu', (_menu, _file) => {
            if (!(_file instanceof TFile)) return;
            const ext = (_file.extension || '').toLowerCase();
            if (ext === 'canvas') return;
            const isSamap = ext === 'samap';
            const isMarkdown = ext === 'md';
            const isImage = IMAGE_EXTENSIONS.includes(ext);
            const isVideo = VIDEO_EXTENSIONS.includes(ext);
            if (!isSamap && !isMarkdown && !isImage && !isVideo) return;
            this.plugin.addShareMenuItemOnce(_menu, async () => this.shareFile(_file));
        }));

        this.registerEvent(this.plugin.app.workspace.on('editor-menu', (_menu, _editor, _view) => {
            const selected = String(_editor.getSelection() || '');
            if (!selected.trim()) return;
            _menu.addItem((item) => {
                item
                    .setTitle(this.plugin.label('shareSelectionInShadowAtlas'))
                    .setIcon('screen-share')
                    .onClick(() => {
                        const sourcePath = _view.file?.path ?? '';
                        void this.shareRenderedMarkdown(
                            selected,
                            this.deriveShareTitle(selected, this.plugin.label('sharedTextBlockTitle')),
                            sourcePath,
                            this.buildOverlayKey('editor-selection', sourcePath, selected),
                        );
                    });
            });
        }));

        this.registerEvent(this.plugin.app.workspace.on('leaf-menu', (_menu, _leaf) => {
            const view = _leaf?.view;
            const file = view instanceof FileView ? view.file : null;
            const isSamapLeaf = file instanceof TFile && file.extension === 'samap';
            // Handle markdown tabs and .samap map tabs. addShareMenuItemOnce dedups,
            // so this never duplicates the entry View.onPaneMenu also adds for maps.
            if (!(view instanceof MarkdownView) && !isSamapLeaf) return;
            this.plugin.addShareMenuItemOnce(_menu, () => this.shareActiveTab(_leaf));
        }));

        // Reading mode media (img/video) context action.
        this.registerDomEvent(document, 'contextmenu', (evt: MouseEvent) => {
            const target = evt.target as HTMLElement | null;
            if (!target) return;
            const mediaEl = target.closest<HTMLImageElement | HTMLVideoElement>('img,video');
            const preview = target.closest('.markdown-preview-view');
            if (!mediaEl || !preview) return;
            const menu = new Menu();
            menu.addItem((item) => {
                item
                    .setTitle(this.plugin.label('shareInShadowAtlas'))
                    .setIcon('screen-share')
                    .onClick(async () => this.shareReadingMediaElement(mediaEl));
            });
            menu.showAtMouseEvent(evt);
            // Suppress Obsidian's own media menu (two stacked menus would be worse),
            // but let the event keep bubbling so other plugins still see it.
            evt.preventDefault();
        });
    }

    /** Share a block/heading/media element hovered in reading mode. */
    async shareInlineReadingElement(_target: HTMLElement, _file: TFile | null = null)
    {
        const tag = _target.tagName.toLowerCase();
        if (tag === 'img' || tag === 'video') {
            await this.shareReadingMediaElement(_target as HTMLImageElement | HTMLVideoElement, _file);
            return;
        }
        if (tag === 'blockquote') {
            const sourcePath = _file?.path || '';
            const titleBase = _file?.basename || this.plugin.label('sharedTextBlockTitle');
            const inner = _target.innerHTML.trim();
            if (!inner) return;
            await this.shareOverlay({
                key: this.buildOverlayKey('reading-inline-quote', sourcePath, inner),
                kind: 'html',
                title: this.deriveShareTitle(_target.textContent || '', titleBase),
                fileName: this.baseNameFromPath(sourcePath) || undefined,
                payload: { html: `<blockquote>${inner}</blockquote>` },
                sourcePath: sourcePath || undefined,
            });
            return;
        }
        const isHeader = /^h[1-6]$/i.test(_target.tagName);
        if (!isHeader) return;
        const sourcePath = _file?.path || '';
        const titleBase = _file?.basename || this.plugin.label('sharedTextBlockTitle');
        const headingName = (_target.getAttribute('data-heading') || _target.textContent || '').trim();
        const markdown = await this.getHeaderSectionMarkdown(_target, _file);
        if (!markdown.trim()) return;
        await this.shareRenderedMarkdown(
            markdown,
            (_target.textContent || '').trim() || titleBase,
            sourcePath,
            this.buildOverlayKey('reading-inline-header-section', sourcePath, markdown),
            undefined,
            headingName || undefined,
        );
    }

    private async getHeaderSectionMarkdown(_header: HTMLElement, _file: TFile | null = null): Promise<string>
    {
        const file = _file ?? this.plugin.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? null;
        if (!file) return '';
        const headingName = (_header.getAttribute('data-heading') || _header.textContent || '').trim();
        if (!headingName) return '';
        const markdown = await this.plugin.app.vault.cachedRead(file);
        const headings = this.plugin.app.metadataCache.getFileCache(file)?.headings ?? [];
        const headingIndex = headings.findIndex((h) => h.heading.toLowerCase() === headingName.toLowerCase());
        if (headingIndex < 0) return '';
        const start = headings[headingIndex].position.start.offset;
        const level = headings[headingIndex].level;
        let end = markdown.length;
        for (let i = headingIndex + 1; i < headings.length; i++) {
            if (headings[i].level <= level) {
                end = headings[i].position.start.offset;
                break;
            }
        }
        return markdown.slice(start, end).trim();
    }

    /** Share whatever the given (or most recent) tab shows; prefers a reading-mode selection. */
    async shareActiveTab(_leaf?: WorkspaceLeaf)
    {
        if (await this.shareReadingSelection(_leaf)) return;
        const leaf = _leaf || this.plugin.app.workspace.getMostRecentLeaf();
        const view = leaf?.view;
        const mdView = view instanceof MarkdownView ? view : this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
        if (mdView?.file) {
            const content = await this.plugin.app.vault.read(mdView.file);
            await this.shareRenderedMarkdown(
                content,
                this.deriveShareTitle(content, mdView.file.basename),
                mdView.file.path,
                this.buildOverlayKey('markdown-tab', mdView.file.path),
            );
            return;
        }

        const file = view instanceof FileView ? view.file : null;
        if (file instanceof TFile) {
            await this.shareFile(file);
            return;
        }

        new Notice(this.plugin.label('shareUnsupportedTab'));
    }

    async shareFile(_file: TFile)
    {
        if (_file.extension === 'samap') {
            await this.shareSamapFileWithPlayers(_file);
            return;
        }
        if (_file.extension === 'md') {
            const content = await this.plugin.app.vault.read(_file);
            await this.shareRenderedMarkdown(
                content,
                this.deriveShareTitle(content, _file.basename),
                _file.path,
                this.buildOverlayKey('markdown-file', _file.path),
            );
            return;
        }

        const mime = this.mimeForFile(_file);
        if (mime.startsWith('image/')) {
            const data = await this.plugin.app.vault.readBinary(_file);
            await this.shareOverlay({
                key: this.buildOverlayKey('file-image', _file.path),
                kind: 'image',
                title: _file.basename,
                fileName: _file.name,
                payload: { fit: 'contain' },
                asset: { mimeType: mime, data },
                sourcePath: _file.path,
            });
            return;
        }
        if (mime.startsWith('video/')) {
            const data = await this.plugin.app.vault.readBinary(_file);
            await this.shareOverlay({
                key: this.buildOverlayKey('file-video', _file.path),
                kind: 'video',
                title: _file.basename,
                fileName: _file.name,
                payload: { fit: 'contain' },
                asset: { mimeType: mime, data },
                video: { muted: true, volume: 1, playing: false, currentTime: 0, progress: 0 },
                sourcePath: _file.path,
            });
            return;
        }

        // Anything else is treated as plain text. Guard the fallback: without it a
        // binary tab (e.g. a PDF) would be read as UTF-8 and broadcast as several
        // megabytes of garbage inside a code block.
        if (!TEXT_SHARE_EXTENSIONS.includes(_file.extension.toLowerCase()) || _file.stat.size > TEXT_SHARE_MAX_BYTES) {
            new Notice(this.plugin.label('shareUnsupportedTab'));
            return;
        }
        const text = await this.plugin.app.vault.read(_file);
        await this.shareRenderedMarkdown(
            `\`\`\`\n${text}\n\`\`\``,
            _file.basename,
            _file.path,
            this.buildOverlayKey('file-text', _file.path),
        );
    }

    /** A .samap is not an overlay — hand it to the plugin's map sharing instead. */
    private async shareSamapFileWithPlayers(_file: TFile)
    {
        try {
            const content = await this.plugin.app.vault.read(_file);
            const parsed = JSON.parse(content || '{}') as { id?: unknown };
            const mapId = typeof parsed?.id === 'string' ? parsed.id : '';
            if (!mapId) {
                new Notice(this.plugin.label('invalidMapFile'));
                return;
            }
            this.plugin.setActiveMap(mapId, 'default');
            new Notice(this.plugin.label('mapSharedWithPlayers'));
        } catch (e) {
            console.error('Shadow Atlas: failed to share .samap from file menu', e);
            new Notice(this.plugin.label('invalidMapFile'));
        }
    }

    private async shareRenderedMarkdown(_markdown: string, _title: string, _sourcePath: string, _key: string, _fileName?: string, _subpath?: string)
    {
        const host = createDiv();
        host.addClass('markdown-preview-view', 'markdown-rendered');
        // Render into a throwaway component instead of the plugin: the host div is
        // discarded right after its HTML is serialized, so any render children
        // registered on the plugin would linger until the plugin unloads — one more
        // leaked child per share.
        const renderOwner = new Component();
        renderOwner.load();
        let html: string;
        try {
            await MarkdownRenderer.render(this.plugin.app, _markdown, host, _sourcePath || '', renderOwner);
            html = host.innerHTML;
        } finally {
            renderOwner.unload();
        }
        await this.shareOverlay({
            key: _key,
            kind: 'html',
            title: _title,
            fileName: _fileName ?? (this.baseNameFromPath(_sourcePath) || undefined),
            payload: { html },
            sourcePath: _sourcePath || undefined,
            subpath: _subpath,
        });
    }

    /**
     * Share the assembled markdown of a map object's popover (label + description
     * + linked page) as an HTML overlay. Called from the map viewer's pin popovers
     * via the link-provider bridge.
     */
    async shareObjectPopover(_markdown: string, _title: string, _sourcePath: string, _keyHint: string)
    {
        const title = (_title || '').trim() || this.deriveShareTitle(_markdown, this.plugin.label('sharedTextBlockTitle'));
        await this.shareRenderedMarkdown(
            _markdown,
            title,
            _sourcePath,
            this.buildOverlayKey('map-popover', _sourcePath, _keyHint),
        );
    }

    private getReadingSelectionHtml(): string
    {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return '';
        const range = sel.getRangeAt(0);
        const anchor = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
            ? range.commonAncestorContainer as Element
            : range.commonAncestorContainer.parentElement;
        if (!anchor || !anchor.closest('.markdown-preview-view')) return '';
        const host = createDiv();
        host.appendChild(range.cloneContents());
        return host.innerHTML.trim();
    }

    private async shareReadingSelection(_leaf?: WorkspaceLeaf): Promise<boolean>
    {
        const html = this.getReadingSelectionHtml();
        if (!html) return false;
        const leaf = _leaf || this.plugin.app.workspace.getMostRecentLeaf();
        const leafFile = leaf?.view instanceof FileView ? leaf.view.file : null;
        const sourcePath = leafFile?.path ?? '';
        const titleBase = leafFile?.basename ?? this.plugin.label('sharedTextBlockTitle');
        const selText = window.getSelection()?.toString() || '';
        await this.shareOverlay({
            key: this.buildOverlayKey('reading-selection', sourcePath, html),
            kind: 'html',
            title: this.deriveShareTitle(selText, titleBase),
            fileName: this.baseNameFromPath(sourcePath) || undefined,
            payload: { html },
            sourcePath: sourcePath || undefined,
        });
        return true;
    }

    private async shareReadingMediaElement(_mediaEl: HTMLImageElement | HTMLVideoElement, _file: TFile | null = null)
    {
        const src = _mediaEl.currentSrc || _mediaEl.getAttribute('src') || '';
        if (!src) {
            new Notice(this.plugin.label('shareUnsupportedTab'));
            return;
        }
        let response: Response;
        try {
            // Not requestUrl(): that speaks HTTP(S) only, while a rendered media
            // element's src is an app:// or blob: URL pointing at local content.
            response = await window.fetch(src);
        } catch (e) {
            console.error('Shadow Atlas: failed to read the media element source', e);
            new Notice(this.plugin.label('shareUnsupportedTab'));
            return;
        }
        if (!response.ok) {
            new Notice(this.plugin.label('shareUnsupportedTab'));
            return;
        }
        let data: ArrayBuffer;
        try {
            data = await response.arrayBuffer();
        } catch (e) {
            // A large video can still fail mid-download after a successful response.
            console.error('Shadow Atlas: failed to read the media element body', e);
            new Notice(this.plugin.label('shareUnsupportedTab'));
            return;
        }
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        const isVideo = _mediaEl.tagName.toLowerCase() === 'video' || contentType.startsWith('video/');
        const mimeType = contentType || (isVideo ? 'video/mp4' : 'image/png');
        const sourcePath = _file?.path ?? this.plugin.app.workspace.getActiveViewOfType(MarkdownView)?.file?.path ?? '';
        const fallbackTitle = _mediaEl.getAttribute('alt') || _mediaEl.getAttribute('title') || this.plugin.label(isVideo ? 'sharedVideoTitle' : 'sharedImageTitle');
        const title = this.mediaTitleFromSrc(src, fallbackTitle);
        const fileName = this.mediaTitleFromSrc(src, '') || undefined;
        await this.shareOverlay({
            key: this.buildOverlayKey(isVideo ? 'reading-video' : 'reading-image', sourcePath, src),
            kind: isVideo ? 'video' : 'image',
            title,
            fileName,
            payload: { fit: 'contain' },
            asset: { mimeType, data },
            video: isVideo ? { muted: true, volume: 1, playing: false, currentTime: 0, progress: 0 } : undefined,
            srcUrl: src,
        });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Active overlay + history
    // ─────────────────────────────────────────────────────────────────────────

    private async shareOverlay(_entry: Omit<OverlayShareEntry, 'id' | 'createdAt'>)
    {
        // A new share always supersedes whatever video was previously the sync
        // master; the Share Dock re-attaches its own master video element (see
        // ShareDockView.render) right after activateShareDockView() below.
        this.disposeMasterVideoSync();
        const existing = this.history.find((h) => h.key === _entry.key) || this.current;
        const id = (existing?.key === _entry.key && existing.id) || this.nextOverlayId();
        const createdAt = Date.now();
        const shareEntry: OverlayShareEntry = { ..._entry, id, createdAt };

        // The previously active share (if any, and if it's a different overlay)
        // is now finished — move it into the history. The new active share never
        // lives in the history itself (only "Aktuell" holds it).
        if (this.current && this.current.key !== shareEntry.key) {
            this.pushHistory(this.current);
        }
        this.current = shareEntry;
        this.history = this.history.filter((h) => h.key !== shareEntry.key);

        this.pushToServer(shareEntry);
        this.persist();
        await this.plugin.activateShareDockView('overlays');
        this.notifyChanged();
        new Notice(this.plugin.label('overlaySharedWithPlayers'));
    }

    /** Push an overlay entry's payload/asset to the server as the active overlay. */
    private pushToServer(_entry: OverlayShareEntry)
    {
        const overlayPayload: Record<string, unknown> = {
            id: _entry.id,
            kind: _entry.kind,
            title: _entry.title,
            createdAt: _entry.createdAt,
            ..._entry.payload,
        };
        if (_entry.video) overlayPayload.video = { ..._entry.video };
        if (_entry.asset) {
            overlayPayload.overlayAssetId = _entry.id;
            overlayPayload.mimeType = _entry.asset.mimeType;
            overlayPayload.assetUrl = `/overlay-assets/${encodeURIComponent(_entry.id)}`;
        }
        this.server?.setActiveOverlay(overlayPayload, _entry.asset || undefined);
    }

    /** Move a finished overlay share into the history (asset stripped for consistency with persistence). */
    private pushHistory(_entry: OverlayShareEntry)
    {
        const historyEntry: OverlayShareEntry = { ..._entry, asset: undefined };
        this.history = [historyEntry, ...this.history.filter((h) => h.key !== historyEntry.key)]
            .slice(0, Math.max(1, this.plugin.settings.overlayShareHistoryLimit || 5));
    }

    getCurrent(): OverlayShareEntry | null
    {
        return this.current;
    }

    getHistory(): OverlayShareEntry[]
    {
        return [...this.history];
    }

    async reshare(_id: string)
    {
        const found = this.history.find((h) => h.id === _id)
            || (this.current?.id === _id ? this.current : null);
        if (!found) return;
        const asset = await this.resolveAsset(found);
        if (!asset && (found.kind === 'image' || found.kind === 'video')) {
            new Notice(this.plugin.label('shareAssetUnavailable'));
            return;
        }
        await this.shareOverlay({
            key: found.key,
            kind: found.kind,
            title: found.title,
            fileName: found.fileName,
            payload: { ...found.payload },
            asset,
            video: found.video ? { ...found.video } : undefined,
            sourcePath: found.sourcePath,
            srcUrl: found.srcUrl,
        });
    }

    /** Remove a single entry from the overlay share history (does not close the current share). */
    deleteHistoryEntry(_id: string)
    {
        this.history = this.history.filter((h) => h.id !== _id);
        this.persist();
        this.notifyChanged();
    }

    close()
    {
        this.disposeMasterVideoSync();
        if (this.current) this.pushHistory(this.current);
        this.current = null;
        this.server?.clearActiveOverlay();
        this.persist();
        this.notifyChanged();
    }

    /** Open the source note/file of a shared overlay, jumping to its anchor if one was recorded. */
    async gotoSource(_entry: OverlayShareEntry)
    {
        const sourcePath = _entry.sourcePath ? normalizePath(_entry.sourcePath) : '';
        const file = sourcePath ? this.plugin.app.vault.getAbstractFileByPath(sourcePath) : null;
        if (!(file instanceof TFile)) {
            new Notice(this.plugin.label('shareDockGotoUnavailable'));
            return;
        }
        const leaf = this.plugin.app.workspace.getLeaf(false);
        await leaf.openFile(file);
        // Scroll to the recorded heading ourselves instead of going through
        // openLinkText's subpath resolution, which briefly highlights/selects
        // the target line — we only want a plain scroll, no marking.
        const subpath = _entry.subpath;
        if (subpath && leaf.view instanceof MarkdownView) {
            const headings = this.plugin.app.metadataCache.getFileCache(file)?.headings ?? [];
            const heading = headings.find((h) => h.heading.toLowerCase() === subpath.toLowerCase());
            if (heading) leaf.view.setEphemeralState({ line: heading.position.start.line });
        }
    }

    /**
     * Re-fetch an overlay's binary asset when it isn't held in memory (a reshare
     * from history after persistence stripped it, or a restore after restart).
     * Vault-file shares are re-read from `sourcePath`; reading-mode shares are
     * re-fetched from `srcUrl`. Returns undefined if neither source is available
     * or the fetch/read fails.
     */
    private async resolveAsset(_entry: OverlayShareEntry): Promise<{ mimeType: string; data: ArrayBuffer } | undefined>
    {
        if (_entry.asset) return _entry.asset;
        try {
            if (_entry.sourcePath) {
                const file = this.plugin.app.vault.getAbstractFileByPath(_entry.sourcePath);
                if (file instanceof TFile) {
                    const data = await this.plugin.app.vault.readBinary(file);
                    return { mimeType: this.mimeForFile(file), data };
                }
            }
            if (_entry.srcUrl) {
                // Same as above: this is a local app://, blob: or data: URL.
                const response = await window.fetch(_entry.srcUrl);
                if (response.ok) {
                    const data = await response.arrayBuffer();
                    const mimeType = response.headers.get('content-type') || (_entry.kind === 'video' ? 'video/mp4' : 'image/png');
                    return { mimeType, data };
                }
            }
        } catch (e) {
            console.error('Shadow Atlas: failed to re-resolve overlay asset', e);
        }
        return undefined;
    }

    /**
     * Restore the overlay half of a persisted ShareState. Silent: no Notice and no
     * forced Share Dock activation, matching a background restore rather than a
     * user-initiated share.
     */
    async restore(_state: ShareState): Promise<void>
    {
        this.history = (_state.overlayShareHistory || []).map((h) => ({ ...h, asset: undefined }));

        const seed = _state.currentOverlay
            ?? (_state.currentOverlayId ? this.history.find((h) => h.id === _state.currentOverlayId) : undefined);
        if (!seed) return;

        // The active overlay must never also live in the history list.
        this.history = this.history.filter((h) => h.id !== seed.id);

        let entry = seed;
        if (!entry.asset && (entry.kind === 'image' || entry.kind === 'video')) {
            const asset = await this.resolveAsset(entry);
            if (!asset) {
                console.warn(`Shadow Atlas: could not restore the last shared overlay '${entry.title}' — its source is no longer available.`);
                return;
            }
            entry = { ...entry, asset };
        }
        this.current = entry;
        this.pushToServer(entry);
        this.notifyChanged();
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Master video sync
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Make `_source` the playback master for the current video overlay: its own
     * play/pause/seek/volume changes drive the shared overlay (player view).
     * Called by the Share Dock, which renders the shared video with native
     * controls. Replaces (disposes) any previously attached master.
     */
    attachMasterVideoSync(_source: HTMLVideoElement)
    {
        this.masterVideoSync?.dispose();
        this.masterVideoSync = new MasterVideoSync(_source, (patch) => this.applyVideoStatePatch(patch));
    }

    /**
     * Detach the current master video element. Must be called by whoever owns the
     * element (the Share Dock) before tearing it out of the DOM: a detached video
     * does not pause itself, so the sync's resync interval would keep broadcasting
     * a frozen playback state and keep the element (and its buffer) alive.
     */
    detachMasterVideoSync()
    {
        this.disposeMasterVideoSync();
    }

    private disposeMasterVideoSync()
    {
        this.masterVideoSync?.dispose();
        this.masterVideoSync = null;
    }

    /**
     * Merge a video-state patch into the current overlay and broadcast it to
     * players. Driven by the Share Dock's master video element (its own
     * play/pause/seek/volume events flow in through `attachMasterVideoSync`).
     */
    private applyVideoStatePatch(_patch: Partial<OverlayVideoState>)
    {
        if (!this.current || this.current.kind !== 'video') return;
        const currentVideo = this.current.video || { muted: true, volume: 1, playing: false, currentTime: 0, progress: 0 };
        this.current.video = { ...currentVideo, ..._patch };
        this.current.payload = {
            ...this.current.payload,
            video: { ...this.current.video },
        };
        this.server?.updateActiveOverlayState({ video: { ...this.current.video } });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Small helpers
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Derive a concise, distinguishable title for a share entry from its markdown:
     * the first heading (without #) or the first non-empty line, lightly cleaned of
     * markdown syntax and truncated. Falls back when nothing usable is found.
     */
    private deriveShareTitle(_markdown: string, _fallback: string): string
    {
        for (const raw of (_markdown || '').split('\n')) {
            const line = raw.trim();
            if (!line) continue;
            const stripped = line.replace(/^#{1,6}\s+/, '').replace(/^>\s?/, '').trim();
            const clean = stripped.replace(/[*_`~#]|\[|\]|\((?:https?:|mailto:)[^)]*\)/g, '').trim();
            if (clean) return clean.length > 60 ? clean.slice(0, 57) + '…' : clean;
        }
        return _fallback;
    }

    /** Extract a filename from a media URL/path for use as a share title. */
    private mediaTitleFromSrc(_src: string, _fallback: string): string
    {
        try {
            const noQuery = _src.split('?')[0].split('#')[0];
            const name = decodeURIComponent(noQuery.split('/').pop() || '');
            return name || _fallback;
        } catch {
            return _fallback;
        }
    }

    /** Last path segment (file name with extension) of a vault path. */
    private baseNameFromPath(_path: string): string
    {
        return (_path || '').split('/').pop() || '';
    }

    private mimeForFile(_file: TFile): string
    {
        const ext = (_file.extension || '').toLowerCase();
        if (!IMAGE_EXTENSIONS.includes(ext) && !VIDEO_EXTENSIONS.includes(ext)) return 'application/octet-stream';
        return mimeTypeForExtension(`.${ext}`, 'application/octet-stream');
    }

    private nextOverlayId(): string
    {
        return `overlay-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    }

    private hashString(_value: string): string
    {
        let h = 2166136261;
        for (let i = 0; i < _value.length; i++) {
            h ^= _value.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return (h >>> 0).toString(16);
    }

    private buildOverlayKey(_kind: string, _source: string, _content = ''): string
    {
        return `${_kind}:${_source}:${this.hashString(_content || _source || _kind)}`;
    }

    private notifyChanged()
    {
        this.plugin.app.workspace.trigger('cow-shadow-atlas-overlay-share-changed', {});
    }
}
