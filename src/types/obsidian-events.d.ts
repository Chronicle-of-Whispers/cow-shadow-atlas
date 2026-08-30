// Declares this plugin's own workspace events so call sites can subscribe to
// them without casting the event name, and so their payloads stay typed.
import 'obsidian';

declare module 'obsidian' {
    interface Workspace {
        on(name: 'cow-shadow-atlas-samap-shared', callback: (data: { mapId?: string; target?: string }) => void, ctx?: unknown): EventRef;
        on(name: 'cow-shadow-atlas-samap-ready', callback: (data: { id?: string }) => void, ctx?: unknown): EventRef;
        on(name: 'cow-shadow-atlas-map-share-changed', callback: (data: Record<string, unknown>) => void, ctx?: unknown): EventRef;
        on(name: 'cow-shadow-atlas-overlay-share-changed', callback: (data: Record<string, unknown>) => void, ctx?: unknown): EventRef;
        /** Undocumented core event: the context menu of a tab header / leaf. */
        on(name: 'leaf-menu', callback: (menu: Menu, leaf: WorkspaceLeaf) => void, ctx?: unknown): EventRef;
        /** Emitted by the Page preview core plugin for every internal link hover. */
        on(name: 'hover-link', callback: (data: {
            event: MouseEvent;
            source: string;
            hoverParent?: HoverParent;
            targetEl?: HTMLElement;
            linktext?: string;
            sourcePath?: string;
        }) => void, ctx?: unknown): EventRef;
    }
}
