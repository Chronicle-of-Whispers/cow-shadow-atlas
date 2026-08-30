export type EventListenerFn = (...args: unknown[]) => void;

export class EventEmitter {
    private readonly events = new Map<string, Set<EventListenerFn>>();
    private readonly eventAbortController = new AbortController();

    /** Register an event listener; the returned handle removes it again. */
    on(event: string, listener: EventListenerFn): () => void {
        let listeners = this.events.get(event);
        if (!listeners) {
            listeners = new Set<EventListenerFn>();
            this.events.set(event, listeners);
        }
        const set = listeners;
        set.add(listener);

        return () => {
            set.delete(listener);
            if (set.size === 0) {
                this.events.delete(event);
            }
        };
    }

    emit(event: string, ...args: unknown[]): void {
        const listeners = this.events.get(event);
        if (!listeners) return;
        // Snapshot: a listener may unsubscribe itself (or others) while we iterate.
        // Each call is isolated so one throwing listener cannot skip the remaining ones.
        for (const listener of [...listeners]) {
            try { listener(...args); }
            catch (e) { console.error(`Shadow Atlas: listener for '${event}' failed:`, e); }
        }
    }

    /** Remove all listeners for a specific event. */
    off(event: string): void {
        this.events.delete(event);
    }

    removeAllListeners(): void {
        this.events.clear();
        this.eventAbortController.abort();
    }

    addEventListenerForElement(_element: EventTarget, _event: string, _listener: EventListener): void {
        _element.addEventListener(_event, _listener, { signal: this.eventAbortController.signal });
    }
}
