// Browser entry for the read-only player page (served from www/). Importing the
// "mapviewer" alias registers the <map-viewer> custom element (three.js bundled
// in). esbuild emits this as a standalone ESM module at www/mapviewer.bundle.js.
import 'mapviewer';
