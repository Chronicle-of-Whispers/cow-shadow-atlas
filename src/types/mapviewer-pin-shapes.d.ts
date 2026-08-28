// The "mapviewer-pin-shapes" specifier is resolved by an esbuild alias to the
// MapViewer engine's pin shape registry module and bundled into main.js. Only
// the built-in shape table is consumed from the plugin side (to seed/rebuild
// the default pins in Settings.pinShapes). Kept as a self-contained global
// ambient declaration (no imports) to mirror ./mapviewer.d.ts. A slash-free
// specifier is used (not "mapviewer/pin-shapes") because esbuild's alias
// feature auto-expands a "mapviewer" alias to match any "mapviewer/*"
// subpath, which would shadow a more specific alias for that subpath.
declare module 'mapviewer-pin-shapes' {
    export const BUILTIN_PIN_SHAPE_IDS: string[];
    export const BUILTIN_PIN_SHAPES: Record<string, { name: string; nameKey?: string; aspect: number; svg: string }>;
    export const DEFAULT_PIN_SHAPE_ID: string;
    export function svgToColorTemplate(source: string): string | null;
}
