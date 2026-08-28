export class EventEmitter {
    constructor() {
      this.events = new Map();
      this.eventAbortController = new AbortController();  
    }
  
    /**
     * Register an event listener
     * @param {string} event - The event name
     * @param {Function} listener - The event handler
     * @returns {() => void} - A handler to remove the event listener
     */
    on(event, listener) {
      if (!this.events.has(event)) {
        this.events.set(event, new Set());
      }
      const listeners = this.events.get(event);
      listeners.add(listener);
  
      // Return a handler to remove the listener
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          this.events.delete(event);
        }
      };
    }
  
    /**
     * Emit an event
     * @param {string} event - The event name
     * @param {...any} args - Arguments to pass to the listeners
     */
    emit(event, ...args) {
      const listeners = this.events.get(event);
      if (!listeners) return;
      // Snapshot: a listener may unsubscribe itself (or others) while we iterate.
      // Each call is isolated so one throwing listener cannot skip the remaining ones.
      for (const listener of [...listeners]) {
        try { listener(...args); }
        catch (e) { console.error(`Shadow Atlas: listener for '${event}' failed:`, e); }
      }
    }
  
    /**
     * Remove all listeners for a specific event
     * @param {string} event - The event name
     */
    off(event) {
      this.events.delete(event);
    }
  
    /**
     * Remove all listeners for all events
     */
    removeAllListeners() {
      this.events.clear();
      this.eventAbortController.abort();
    }

    addEventListenerForElement(_element, _event, _listener)
    {
        _element.addEventListener(_event, _listener,  { signal: this.eventAbortController.signal });
    }
    
  }

  