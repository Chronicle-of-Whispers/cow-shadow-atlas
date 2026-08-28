/** Address players use to reach the shared map. */
export interface ShareInfo {
  ip: string;
  port: number;
  url: string;
}

/** Raw fog mask payload exchanged with the engine: width/height + grayscale bytes. */
export interface FogData {
  w: number;
  h: number;
  d: ArrayBuffer;
}

/**
 * A single pin shape/icon definition, as consumed by <map-viewer>'s
 * setPinShapes(). Exactly one of `svg`/`src` must be set: `svg` is an inline,
 * tintable SVG template ({{COLOR}} placeholder); `src` is an image URL/data
 * URL used as-is (no tinting).
 */
export interface PinShapeDef {
  id: string;
  name: string;
  nameKey?: string;
  aspect: number;
  svg?: string;
  src?: string;
  builtin?: boolean;
}

/**
 * The subset of the (JS) CowShadowAtlasServer surface the DM view and its collaborators
 * rely on. Declaring it here lets the TypeScript side drop `any` and get real
 * checking against the server facade.
 */
export interface ServerApi {
  saveMapObjects(mapId: string, data: unknown, liveView: boolean): Promise<void>;
  getMapObjects(mapId: string): Promise<unknown>;
  saveMapFog(mapId: string, data: FogData, liveView: boolean): Promise<void>;
  getMapFog(mapId: string): Promise<FogData | null>;
  getMapImage(mapId: string): Promise<Uint8Array | ArrayBuffer | null>;
  getMapImageFile?(mapId: string): Promise<string | null>;
  getMapImageMtime?(mapId: string): Promise<number>;
  saveMapThumbnail?(mapId: string, data: ArrayBuffer): Promise<void>;
  getMapThumbnail?(mapId: string): Promise<Uint8Array | ArrayBuffer | null>;
  getMapThumbnailMtime?(mapId: string): Promise<number>;
  isMapShared(mapId: string): boolean;
  forceMapUpdate(mapId: string): void;
  broadcastCursor(mapId: string, data: Record<string, unknown>): void;
  broadcastObjectTransform(mapId: string, data: Record<string, unknown>): void;
  broadcastVideoState(mapId: string, data: Record<string, unknown>): void;
  broadcastCamera(mapId: string, data: Record<string, unknown>): void;
  setActiveOverlay(overlay: Record<string, unknown> | null, asset?: { mimeType: string; data: ArrayBuffer }): void;
  clearActiveOverlay(): void;
  updateActiveOverlayState(patch: Record<string, unknown>): void;
  getShareInfo?(): ShareInfo | undefined;
  setActiveMap(mapId: string, target?: string): void;
  setPinShapes(defs: PinShapeDef[]): void;
}

/** Suggestion / link provider object handed to the embedded <map-viewer>. */
export interface MapViewerLinkProvider {
  getSuggestions(query: string): Array<{ label: string; value: string; sub?: string }>;
  openLink(value: string): void;
  /** Autocomplete suggestions for the "Obsidian link" field (any vault file). */
  getFileSuggestions?(query: string): Array<{ label: string; value: string; sub?: string }>;
  /** Opens the "Obsidian link" field's target (any vault file, e.g. another .samap map). */
  openFileLink?(value: string): void;
  renderLink(value: string, targetEl: HTMLElement): void | Promise<void>;
  renderMarkdown(text: string, targetEl: HTMLElement): void | Promise<void>;
  applyMarkdownTheme(root: ShadowRoot, content: HTMLElement): void;
  /** Share a map object's popover content with players (optional; DM side only). */
  shareObject?(obj: { objectId?: string; label?: string; description?: string; popoverUrl?: string }): void | Promise<void>;
}

/** Storage adapter object handed to the embedded <map-viewer>. */
export interface MapViewerStorageAdapter {
  saveObjects(key: string, data: unknown): Promise<void>;
  loadObjects(key: string): Promise<unknown>;
  saveFog(key: string, data: FogData): Promise<void>;
  loadFog(key: string): Promise<FogData | null>;
}

/** The custom <map-viewer> element, typed for the handful of members the view touches. */
export interface MapViewerElement extends HTMLElement {
  language: string;
  showToast?(text: string, opts?: { color?: string; error?: boolean }): void;
  setStorageAdapter(adapter: MapViewerStorageAdapter): void;
  setLinkProvider(provider: MapViewerLinkProvider): void;
  setPinShapes(defs: PinShapeDef[]): void;
  /** The underlying MapViewer engine (null until the map is ready). */
  engine?: {
    getCameraState(): { x: number; y: number; zoom: number };
    setCameraState(state: { x?: number; y?: number; zoom?: number }): void;
  } | null;
}
