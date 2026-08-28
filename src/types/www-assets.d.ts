// The "www-assets" specifier is resolved by an esbuild plugin to the contents of
// the player page files (www/index.html and the standalone player bundle), keyed
// by file name. They are inlined into main.js because Obsidian only installs
// main.js/manifest.json/styles.css from a release.
declare module 'www-assets' {
    const assets: Record<string, string>;
    export default assets;
}
