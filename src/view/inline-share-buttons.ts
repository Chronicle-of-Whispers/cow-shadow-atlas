import { Component, MarkdownView, TFile, setIcon } from 'obsidian';
import type CowShadowAtlas from '../main';

type InlineShareMarker = {
    target: HTMLElement;
    button: HTMLButtonElement;
    container: HTMLElement;
    file: TFile | null;
};

/**
 * The small "share" icon shown while hovering blocks, images and videos in
 * reading mode, plus the frame that outlines the region a click would share.
 *
 * The icons are absolutely positioned children of document.body rather than of
 * the preview, so mutating the preview can never feed back into a render loop.
 * That in turn means their positions must be recomputed on scroll/resize and
 * whenever Obsidian lazily renders more of the note.
 */
export class InlineShareButtons extends Component {

    private markers: InlineShareMarker[] = [];
    // One observer per visible reading-mode preview.
    private observers: MutationObserver[] = [];
    private refreshTimer: number | null = null;
    // Pending animation frame for the scroll-driven repositioning.
    private positionFrame: number | null = null;
    // Single reusable frame drawn around the region a hovered icon will share.
    private highlightEl: HTMLDivElement | null = null;

    constructor(
        private readonly plugin: CowShadowAtlas,
        private readonly shareElement: (_target: HTMLElement, _file: TFile | null) => Promise<void>,
    ) {
        super();
    }

    onload()
    {
        const refresh = () => this.refresh();
        const update = () => this.queuePositionUpdate();
        this.registerEvent(this.plugin.app.workspace.on('active-leaf-change', refresh));
        this.registerEvent(this.plugin.app.workspace.on('layout-change', refresh));
        this.registerDomEvent(window, 'resize', refresh);
        this.registerDomEvent(window, 'scroll', update, true);
        // A MutationObserver per preview (see refresh) picks up content that Obsidian
        // renders lazily while scrolling, so no scroll-driven full rebuild is needed
        // here (those caused heavy refresh loops).
        refresh();
    }

    onunload()
    {
        if (this.refreshTimer != null) window.clearTimeout(this.refreshTimer);
        if (this.positionFrame != null) window.cancelAnimationFrame(this.positionFrame);
        this.positionFrame = null;
        this.clearMarkers();
        this.highlightEl?.remove();
        this.highlightEl = null;
    }

    /** Rebuild every icon. Also the entry point when the setting is toggled. */
    refresh()
    {
        this.clearMarkers();
        if (!this.plugin.settings.showInlineShareButton) return;
        // Scan every visible reading-mode preview (not just the active leaf) so the
        // icons survive when focus moves elsewhere — e.g. to the Share Dock right
        // after a share — and appear across split panes.
        const leaves = this.plugin.app.workspace.getLeavesOfType('markdown');
        for (const leaf of leaves) {
            const view = leaf.view;
            if (!(view instanceof MarkdownView)) continue;
            const preview = view.containerEl.querySelector('.markdown-preview-view') as HTMLElement | null;
            if (!preview) continue;
            // Markers live on the main window's body, so a preview inside a popout
            // window would get icons placed with that window's viewport coordinates.
            if (preview.ownerDocument !== document) continue;
            const prect = preview.getBoundingClientRect();
            if (prect.width <= 0 || prect.height <= 0) continue;
            const file = view.file ?? null;
            const targets = preview.querySelectorAll('img, video, blockquote, h1, h2, h3, h4, h5, h6');
            targets.forEach((raw) => {
                const target = raw as HTMLElement;
                // Only the outermost quote gets a share icon (skip nested blockquotes).
                if (target.tagName.toLowerCase() === 'blockquote' && target.parentElement?.closest('blockquote')) return;
                const rect = target.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return;
                const iconBtn = document.createElement('button');
                iconBtn.type = 'button';
                iconBtn.className = 'cow-shadow-atlas-inline-share-icon';
                iconBtn.setAttribute('aria-label', this.plugin.label('shareInShadowAtlas'));
                iconBtn.setAttribute('title', this.plugin.label('shareInShadowAtlas'));
                setIcon(iconBtn, 'screen-share');
                iconBtn.addEventListener('mouseenter', () => this.showHighlight(target, preview));
                iconBtn.addEventListener('mouseleave', () => this.hideHighlight());
                iconBtn.addEventListener('click', async (evt) => {
                    evt.preventDefault();
                    evt.stopPropagation();
                    this.hideHighlight();
                    await this.shareElement(target, file);
                });
                document.body.appendChild(iconBtn);
                this.markers.push({ target, button: iconBtn, container: preview, file });
            });
            this.observePreview(preview);
        }
        this.updatePositions();
    }

    private clearMarkers()
    {
        this.observers.forEach((o) => o.disconnect());
        this.observers = [];
        this.markers.forEach((marker) => marker.button.remove());
        this.markers = [];
        this.hideHighlight();
    }

    /**
     * Debounced rebuild. Triggered by the preview MutationObserver when Obsidian
     * renders more of the note. Safe from feedback loops because the icon buttons
     * live on document.body, not inside the preview.
     */
    private scheduleRefresh()
    {
        if (this.refreshTimer != null) window.clearTimeout(this.refreshTimer);
        this.refreshTimer = window.setTimeout(() => {
            this.refreshTimer = null;
            this.refresh();
        }, 200);
    }

    /**
     * Re-place inline share icons whenever a reading-mode preview mutates
     * (Obsidian renders sections lazily as they scroll into view).
     */
    private observePreview(_preview: HTMLElement)
    {
        const observer = new MutationObserver(() => this.scheduleRefresh());
        observer.observe(_preview, { childList: true, subtree: true });
        this.observers.push(observer);
    }

    /**
     * Coalesce position updates into one animation frame. Scroll events fire far
     * more often than the screen refreshes, and every update does a
     * getBoundingClientRect() per marker (forcing a layout flush).
     */
    private queuePositionUpdate()
    {
        if (this.positionFrame != null) return;
        this.positionFrame = window.requestAnimationFrame(() => {
            this.positionFrame = null;
            this.updatePositions();
        });
    }

    private updatePositions()
    {
        const buttonWidth = 22;
        const buttonHeight = 22;
        // All markers of one preview share the same container rect; measuring it
        // once per container instead of once per marker halves the forced layout
        // flushes, which matters on long notes with many headings/images.
        const containerRects = new Map<HTMLElement, DOMRect>();
        for (const marker of this.markers) {
            if (!marker.target.isConnected || !marker.container.isConnected) {
                marker.button.remove();
                continue;
            }
            const rect = marker.target.getBoundingClientRect();
            let crect = containerRects.get(marker.container);
            if (!crect) {
                crect = marker.container.getBoundingClientRect();
                containerRects.set(marker.container, crect);
            }
            const anchorY = rect.top + 6;
            // Clip to the reading pane: once the target scrolls up past the content
            // top (i.e. under the tab/toolbar) or below the content bottom, hide the
            // icon so it slides behind the toolbar instead of floating over it.
            if (rect.width <= 0 || rect.height <= 0 ||
                anchorY < crect.top || anchorY > crect.bottom - buttonHeight) {
                marker.button.removeClass('is-visible');
                continue;
            }
            const left = Math.min(crect.right - buttonWidth - 6, Math.max(crect.left + 6, rect.right - buttonWidth - 4));
            marker.button.setCssProps({ '--cow-shadow-atlas-x': `${left}px`, '--cow-shadow-atlas-y': `${anchorY}px` });
            marker.button.addClass('is-visible');
        }
        this.markers = this.markers.filter((marker) => marker.button.isConnected);
    }

    private ensureHighlightFrame(): HTMLDivElement
    {
        if (!this.highlightEl) {
            const el = document.createElement('div');
            el.className = 'cow-shadow-atlas-share-highlight-frame';
            document.body.appendChild(el);
            this.highlightEl = el;
        }
        return this.highlightEl;
    }

    /**
     * Draw a single frame around the whole region a share icon would share (one
     * rectangle, even for a multi-block header section). Clamped to the reading
     * pane so the frame never spills over the toolbar.
     */
    private showHighlight(_target: HTMLElement, _container: HTMLElement)
    {
        const targets = this.highlightTargets(_target);
        let top = Infinity, left = Infinity, right = -Infinity, bottom = -Infinity;
        for (const el of targets) {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            top = Math.min(top, r.top);
            left = Math.min(left, r.left);
            right = Math.max(right, r.right);
            bottom = Math.max(bottom, r.bottom);
        }
        if (!Number.isFinite(top)) { this.hideHighlight(); return; }
        const c = _container.getBoundingClientRect();
        top = Math.max(top, c.top);
        bottom = Math.min(bottom, c.bottom);
        left = Math.max(left, c.left);
        right = Math.min(right, c.right);
        if (bottom <= top || right <= left) { this.hideHighlight(); return; }
        const pad = 3;
        const frame = this.ensureHighlightFrame();
        frame.setCssProps({
            '--cow-shadow-atlas-x': `${left - pad}px`,
            '--cow-shadow-atlas-y': `${top - pad}px`,
            '--cow-shadow-atlas-w': `${(right - left) + pad * 2}px`,
            '--cow-shadow-atlas-h': `${(bottom - top) + pad * 2}px`,
        });
        frame.addClass('is-visible');
    }

    private hideHighlight()
    {
        this.highlightEl?.removeClass('is-visible');
    }

    /**
     * Elements that make up the region a share icon would share. For a header this
     * is the whole section: the heading block plus following blocks until the next
     * heading of the same or higher level.
     */
    private highlightTargets(_target: HTMLElement): HTMLElement[]
    {
        if (!/^h[1-6]$/i.test(_target.tagName)) return [_target];
        const level = parseInt(_target.tagName.substring(1), 10);
        const block = (_target.closest('[class*="el-h"]') as HTMLElement) || _target;
        const els: HTMLElement[] = [block];
        let el = block.nextElementSibling as HTMLElement | null;
        while (el) {
            const heading = el.matches('h1,h2,h3,h4,h5,h6') ? el : el.querySelector('h1,h2,h3,h4,h5,h6');
            if (heading) {
                const l = parseInt((heading as HTMLElement).tagName.substring(1), 10);
                if (l <= level) break;
            }
            els.push(el);
            el = el.nextElementSibling as HTMLElement | null;
        }
        return els;
    }
}
