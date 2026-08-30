import { App, TFile } from 'obsidian';
import { mimeTypeForExtension } from '../shared/mime';
import { extName } from '../shared/vault-fs';
import { MapImageCache } from './map-image-cache';
import type { ServerApi } from '../types/types';

// Longest edge of a generated map thumbnail; the other edge is scaled to keep
// the source aspect ratio (never upscaled).
const THUMBNAIL_MAX_SIZE = 512;
const THUMBNAIL_MIME = 'image/webp';

/**
 * Render a downscaled WebP thumbnail of a map's base media (image, or a video's
 * first frame) and return its bytes, or null when the media can't be decoded.
 * Lives on the renderer side because the Node server has no image decoder.
 */
export async function createMapThumbnail(_source: Blob, _maxSize = THUMBNAIL_MAX_SIZE): Promise<ArrayBuffer | null> {
  try {
    if (_source.type.startsWith('video/')) return await thumbnailFromVideo(_source, _maxSize);
    const bitmap = await createImageBitmap(_source);
    try {
      return await encodeThumbnail(bitmap, bitmap.width, bitmap.height, _maxSize);
    } finally {
      bitmap.close();
    }
  } catch (e) {
    // A missing thumbnail only costs performance (the full image is used then),
    // so a decode failure must never bubble into the drop or preview flow.
    console.error('Shadow Atlas: failed to create the map thumbnail', e);
    return null;
  }
}

async function thumbnailFromVideo(_source: Blob, _maxSize: number): Promise<ArrayBuffer | null> {
  const url = URL.createObjectURL(_source);
  const video = createEl('video');
  try {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      video.addEventListener('loadeddata', () => resolve(), { once: true });
      video.addEventListener('error', () => reject(new Error('video could not be decoded')), { once: true });
    });
    if (!video.videoWidth || !video.videoHeight) return null;
    return await encodeThumbnail(video, video.videoWidth, video.videoHeight, _maxSize);
  } finally {
    video.src = '';
    URL.revokeObjectURL(url);
  }
}

async function encodeThumbnail(_frame: CanvasImageSource, _width: number, _height: number, _maxSize: number): Promise<ArrayBuffer | null> {
  // Keep the aspect ratio: both edges are scaled by the same factor, and the
  // image is never upscaled (scale is clamped to 1).
  const scale = Math.min(1, _maxSize / Math.max(_width, _height));
  const width = Math.max(1, Math.round(_width * scale));
  const height = Math.max(1, Math.round(_height * scale));
  const canvas = createEl('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(_frame, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, THUMBNAIL_MIME, 0.8));
  if (!blob) return null;
  return await blob.arrayBuffer();
}

/**
 * Renders a `.samap` file's base map image (no fog, no objects) into a target
 * element, for use in embeds and link-hover popovers. Prefers the map's
 * generated thumbnail and falls back to the full base image, resolving the map
 * id from the file itself and the bytes through the local server.
 */
export class MapPreview {
  private cache = new MapImageCache(3);

  constructor(
    private app: App,
    private getServer: () => ServerApi | null,
    private label: (id: string) => string,
  ) {}

  /** Render the map's base image into `targetEl`, or a fallback message when unavailable. */
  async render(file: TFile, targetEl: HTMLElement): Promise<void> {
    targetEl.empty();
    const resolved = await this.resolve(file);
    if (!resolved) {
      targetEl.createEl('em', { text: this.label('mapPreviewUnavailable') });
      return;
    }
    if (resolved.mime.startsWith('video/')) {
      const video = targetEl.createEl('video', { cls: 'cow-shadow-atlas-map-preview-media' });
      video.muted = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.src = resolved.url;
    } else {
      const img = targetEl.createEl('img', { cls: 'cow-shadow-atlas-map-preview-media' });
      img.src = resolved.url;
    }
  }

  /** Revoke every cached blob URL (called on plugin unload). */
  dispose(): void {
    this.cache.clear();
  }

  private async resolveMapId(file: TFile): Promise<string | null> {
    try {
      const content = await this.app.vault.cachedRead(file);
      const parsed = JSON.parse(content || '{}') as { id?: unknown };
      return typeof parsed?.id === 'string' && parsed.id ? parsed.id : null;
    } catch {
      // A corrupt/half-written .samap must not throw here — just no preview.
      return null;
    }
  }

  private async resolve(file: TFile): Promise<{ url: string; mime: string } | null> {
    const server = this.getServer();
    if (!server) return null;
    const id = await this.resolveMapId(file);
    if (!id) return null;

    return (await this.resolveThumbnail(server, id)) ?? (await this.resolveFullImage(server, id));
  }

  private async resolveThumbnail(server: ServerApi, id: string): Promise<{ url: string; mime: string } | null> {
    const mtime = (await server.getMapThumbnailMtime?.(id)) || 0;
    if (!mtime) return null;
    const key = `t${mtime}`;
    const cached = this.cache.get(id, key);
    if (cached) return { url: cached, mime: THUMBNAIL_MIME };

    const buffer = await server.getMapThumbnail?.(id);
    if (!buffer) return null;
    const url = URL.createObjectURL(new Blob([buffer], { type: THUMBNAIL_MIME }));
    this.cache.set(id, url, key);
    return { url, mime: THUMBNAIL_MIME };
  }

  private async resolveFullImage(server: ServerApi, id: string): Promise<{ url: string; mime: string } | null> {
    const servedFile = (await server.getMapImageFile?.(id)) ?? '';
    if (!servedFile) return null;
    const mime = mimeTypeForExtension(extName(servedFile).toLowerCase(), 'image/jpeg');

    const mtime = (await server.getMapImageMtime?.(id)) || 0;
    const key = mtime ? `i${mtime}` : '';
    const cached = key ? this.cache.get(id, key) : null;
    if (cached) return { url: cached, mime };

    const buffer = await server.getMapImage(id);
    if (!buffer) return null;
    const blob = new Blob([buffer], { type: mime });
    const url = URL.createObjectURL(blob);
    this.cache.set(id, url, key || `i${Date.now()}`);
    // Maps whose image predates the thumbnail feature get one generated here, so
    // the next preview is served from the small file instead of the full image.
    void this.backfillThumbnail(server, id, blob);
    return { url, mime };
  }

  private async backfillThumbnail(server: ServerApi, id: string, source: Blob): Promise<void> {
    if (!server.saveMapThumbnail) return;
    const data = await createMapThumbnail(source);
    if (!data) return;
    try {
      await server.saveMapThumbnail(id, data);
    } catch (e) {
      console.error('Shadow Atlas: failed to store the map thumbnail', e);
    }
  }
}

