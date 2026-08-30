// Single source of truth for file-extension → MIME type mapping, shared by the
// static http server (which file types it may serve) and the DM view (deriving
// the media type handed to the embedded map-viewer engine).
export const MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
    '.ico': 'image/x-icon',
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.json': 'application/json',
    '.css': 'text/css',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.ogv': 'video/ogg',
    '.ogg': 'video/ogg',
    '.mov': 'video/quicktime',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.bin': 'application/octet-stream',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.doc': 'application/msword',
    '.eot': 'application/vnd.ms-fontobject',
    '.ttf': 'application/x-font-ttf',
});

// File extensions (without the leading dot) that may be shared as overlay media.
export const IMAGE_EXTENSIONS: readonly string[] = Object.freeze(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp']);
export const VIDEO_EXTENSIONS: readonly string[] = Object.freeze(['mp4', 'webm', 'ogv', 'ogg', 'mov']);

// Resolve the MIME type for a file extension (including the leading dot),
// falling back to 'text/plain' for unknown types.
export function mimeTypeForExtension(_fileExtension: string, _fallback = 'text/plain'): string
{
    return MIME_BY_EXT[(_fileExtension || '').toLowerCase()] || _fallback;
}
