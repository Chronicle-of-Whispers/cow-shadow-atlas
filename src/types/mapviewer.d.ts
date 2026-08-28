// The "mapviewer" specifier is resolved by an esbuild alias to the MapViewer
// engine source (plain JS) and bundled into main.js. It is imported purely for
// its side effect of registering the <map-viewer> custom element, so no type
// surface is needed here.
declare module 'mapviewer';
