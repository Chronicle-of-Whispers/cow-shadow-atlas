import type { ServerApi } from '../types/types';

/** Throttle window (ms) for live cursor / object-transform broadcasts (~20 fps). */
const BROADCAST_THROTTLE_MS = 50;

/**
 * Forwards the DM's live interactions (cursor movement, in-progress object
 * drag/resize/rotate, and camera pan/zoom) to the websocket broadcast so player
 * pages mirror them in real-time. The cursor / object / camera streams are
 * throttled to ~20 fps to avoid flooding the socket.
 *
 * The object-transform stream is gated by a "live view" predicate; the camera
 * stream is gated by a separate "live pan & zoom" predicate. The live cursor is
 * intentionally not gated.
 */
export class LiveBroadcaster {
  private cursorThrottle: ReturnType<typeof setTimeout> | null = null;
  private objTransformTimer: ReturnType<typeof setTimeout> | null = null;
  private objTransformLatest: Record<string, unknown> | null = null;
  private cameraTimer: ReturnType<typeof setTimeout> | null = null;
  private cameraLatest: Record<string, unknown> | null = null;

  constructor(
    private getServer: () => ServerApi | null,
    private getMapId: () => string | null,
    private isLiveViewEnabled: () => boolean,
    private isLivePanZoomEnabled: () => boolean,
  ) {}

  /** Broadcast a live-cursor activation/style change immediately (not throttled). */
  cursorChange(detail: { active: boolean; size?: number; color?: string }): void {
    const server = this.getServer();
    const mapId = this.getMapId();
    if (!server || !mapId) return;
    server.broadcastCursor(mapId, { active: detail.active, size: detail.size, color: detail.color });
  }

  /** Broadcast a live-cursor move, throttled to ~20 fps. */
  cursorMove(detail: { worldX: number; worldY: number }): void {
    if (this.cursorThrottle) return;
    this.cursorThrottle = setTimeout(() => { this.cursorThrottle = null; }, BROADCAST_THROTTLE_MS);
    const server = this.getServer();
    const mapId = this.getMapId();
    if (!server || !mapId) return;
    server.broadcastCursor(mapId, { active: true, worldX: detail.worldX, worldY: detail.worldY });
  }

  /**
   * Broadcast an in-progress object transform with leading + trailing edges so
   * the final resting position is always transmitted. No-op while live view is
   * off (so nothing leaks and the throttle isn't even armed).
   */
  objectTransform(detail: Record<string, unknown>): void {
    if (!this.isLiveViewEnabled()) return;
    this.objTransformLatest = detail;
    if (this.objTransformTimer) return;
    this.flushObjectTransform(); // leading edge — send immediately
    this.objTransformTimer = setTimeout(() => {
      this.objTransformTimer = null;
      this.flushObjectTransform(); // trailing edge — send the latest buffered position
    }, BROADCAST_THROTTLE_MS);
  }

  private flushObjectTransform(): void {
    if (!this.objTransformLatest) return;
    // Live View gate: when off, drop any buffered transform so nothing leaks.
    if (!this.isLiveViewEnabled()) { this.objTransformLatest = null; return; }
    const server = this.getServer();
    const mapId = this.getMapId();
    if (server && mapId) {
      // The server assigns the (globally monotonic) sequence number so it
      // survives view rebuilds — see broadcastObjectTransform.
      server.broadcastObjectTransform(mapId, this.objTransformLatest);
    }
    this.objTransformLatest = null;
  }

  /**
   * Immediately broadcast a video object's playback state (play/pause/seek/loop)
   * to players. These events are infrequent (a control click or a ~2s periodic
   * resync), so they're sent without throttling. Gated by Live View so nothing
   * leaks when the DM isn't actively sharing.
   */
  videoState(detail: Record<string, unknown>): void {
    if (!this.isLiveViewEnabled()) return;
    const server = this.getServer();
    const mapId = this.getMapId();
    if (!server || !mapId) return;
    server.broadcastVideoState(mapId, detail);
  }

  /**
   * Immediately broadcast a Live Pan & Zoom activation change (not throttled).
   * `active` true makes players follow the DM's camera; false tells them to
   * restore the camera they had before the live session started.
   */
  cameraActivation(active: boolean, state: { x: number; y: number; zoom: number } | null): void {
    const server = this.getServer();
    const mapId = this.getMapId();
    if (!server || !mapId) return;
    server.broadcastCamera(mapId, { active, ...(state ?? {}) });
  }

  /**
   * Broadcast a live camera (pan/zoom) update with leading + trailing edges so
   * the final resting view is always transmitted. No-op while Live Pan & Zoom is
   * off (so nothing leaks and the throttle isn't even armed).
   */
  cameraSync(detail: { x: number; y: number; zoom: number }): void {
    if (!this.isLivePanZoomEnabled()) return;
    this.cameraLatest = { active: true, ...detail };
    if (this.cameraTimer) return;
    this.flushCamera(); // leading edge — send immediately
    this.cameraTimer = setTimeout(() => {
      this.cameraTimer = null;
      this.flushCamera(); // trailing edge — send the latest buffered view
    }, BROADCAST_THROTTLE_MS);
  }

  private flushCamera(): void {
    if (!this.cameraLatest) return;
    if (!this.isLivePanZoomEnabled()) { this.cameraLatest = null; return; }
    const server = this.getServer();
    const mapId = this.getMapId();
    if (server && mapId) server.broadcastCamera(mapId, this.cameraLatest);
    this.cameraLatest = null;
  }

  /** Cancel any pending timers so nothing fires after the viewer is torn down. */
  dispose(): void {
    if (this.cursorThrottle) { clearTimeout(this.cursorThrottle); this.cursorThrottle = null; }
    if (this.objTransformTimer) { clearTimeout(this.objTransformTimer); this.objTransformTimer = null; }
    if (this.cameraTimer) { clearTimeout(this.cameraTimer); this.cameraTimer = null; }
    this.objTransformLatest = null;
    this.cameraLatest = null;
  }
}
