import type { OverlayVideoState } from '../main';

/**
 * Turns an `HTMLVideoElement` into the "master" for a shared video overlay:
 * Obsidian's own video element (e.g. the one in a rendered note) stays the
 * single source of truth, and every play/pause/seek/volume change the user
 * makes on it is forwarded via `onState`. Used so a player-view / share-dock
 * overlay video always mirrors the original element instead of drifting out
 * of sync.
 *
 * Reusable for any case where "Obsidian is master" video sync is needed
 * (mirrors the pattern used for SAMAP video objects in the map viewer).
 */
export class MasterVideoSync
{
    private readonly source: HTMLVideoElement;
    private readonly onState: (patch: Partial<OverlayVideoState>) => void;
    private readonly resyncMs: number;
    private readonly timeThrottleMs: number;
    private resyncTimer: ReturnType<typeof setInterval> | null = null;
    private timeThrottleTimer: ReturnType<typeof setTimeout> | null = null;
    private disposed = false;

    private readonly handlers: Array<[string, EventListener]> = [];

    constructor(
        _source: HTMLVideoElement,
        _onState: (patch: Partial<OverlayVideoState>) => void,
        _opts: { resyncMs?: number; timeThrottleMs?: number } = {},
    )
    {
        this.source = _source;
        this.onState = _onState;
        this.resyncMs = _opts.resyncMs ?? 2000;
        this.timeThrottleMs = _opts.timeThrottleMs ?? 250;

        this.bind('play', () => this.emitSnapshot());
        this.bind('pause', () => this.emitSnapshot());
        this.bind('seeked', () => this.emitSnapshot());
        this.bind('ended', () => this.emitSnapshot());
        this.bind('volumechange', () => this.emitSnapshot());
        this.bind('loadedmetadata', () => this.emitSnapshot());
        this.bind('timeupdate', () => this.throttledTimeUpdate());

        this.resyncTimer = setInterval(() => {
            if (!this.source.paused) this.emitSnapshot();
        }, this.resyncMs);
    }

    private bind(_type: string, _listener: EventListener)
    {
        this.source.addEventListener(_type, _listener);
        this.handlers.push([_type, _listener]);
    }

    private throttledTimeUpdate()
    {
        if (this.timeThrottleTimer) return;
        this.timeThrottleTimer = setTimeout(() => {
            this.timeThrottleTimer = null;
            this.emitSnapshot();
        }, this.timeThrottleMs);
    }

    private snapshot(): OverlayVideoState
    {
        const v = this.source;
        const duration = v.duration;
        const progress = Number.isFinite(duration) && duration > 0 ? (v.currentTime || 0) / duration : 0;
        return {
            playing: !v.paused && !v.ended,
            currentTime: v.currentTime || 0,
            progress: Math.max(0, Math.min(1, progress)),
            muted: v.muted,
            volume: v.volume,
        };
    }

    private emitSnapshot()
    {
        if (this.disposed) return;
        this.onState(this.snapshot());
    }

    /** Snapshot used to seed the overlay entry's initial video state. */
    getInitialState(): OverlayVideoState
    {
        return this.snapshot();
    }

    play()
    {
        this.source.play().catch(() => { /* ignore autoplay rejection */ });
    }

    pause()
    {
        this.source.pause();
    }

    stop()
    {
        this.source.pause();
        try { this.source.currentTime = 0; } catch { /* ignore */ }
    }

    setMuted(_muted: boolean)
    {
        this.source.muted = _muted;
    }

    setVolume(_volume: number)
    {
        this.source.volume = Math.max(0, Math.min(1, _volume));
    }

    seekProgress(_progress: number)
    {
        const duration = this.source.duration;
        if (!Number.isFinite(duration) || duration <= 0) return;
        try { this.source.currentTime = duration * Math.max(0, Math.min(1, _progress)); } catch { /* ignore */ }
    }

    dispose()
    {
        if (this.disposed) return;
        this.disposed = true;
        for (const [type, listener] of this.handlers) this.source.removeEventListener(type, listener);
        this.handlers.length = 0;
        if (this.resyncTimer) { clearInterval(this.resyncTimer); this.resyncTimer = null; }
        if (this.timeThrottleTimer) { clearTimeout(this.timeThrottleTimer); this.timeThrottleTimer = null; }
    }
}
