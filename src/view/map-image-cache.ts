/**
 * Bounded LRU cache of object URLs for map base images, keyed by map id and
 * validated by a content key (the image file's mtime). Lets repeated map
 * switches reuse an existing blob URL instead of re-reading the image from disk
 * and re-creating a Blob each time. Evicted / replaced URLs are revoked so they
 * don't leak.
 */
export class MapImageCache {
  private cache: Map<string, { url: string; key: string }> = new Map();

  constructor(private max = 5) {}

  /**
   * Return the cached URL for a map if its content key still matches, refreshing
   * the entry's LRU recency. Returns null on a miss (caller should create one and
   * call {@link set}).
   */
  get(mapId: string, key: string): string | null {
    const cached = this.cache.get(mapId);
    if (cached && cached.key === key) {
      // Refresh LRU recency.
      this.cache.delete(mapId);
      this.cache.set(mapId, cached);
      return cached.url;
    }
    return null;
  }

  /** Store (or replace) the URL for a map, revoking any stale URL and evicting LRU overflow. */
  set(mapId: string, url: string, key: string): void {
    const prev = this.cache.get(mapId);
    if (prev) { URL.revokeObjectURL(prev.url); this.cache.delete(mapId); }
    this.cache.set(mapId, { url, key });
    this.evict();
  }

  /** Revoke every cached object URL and empty the cache. */
  clear(): void {
    for (const { url } of this.cache.values()) URL.revokeObjectURL(url);
    this.cache.clear();
  }

  /** Evict least-recently-used blob URLs until within the size limit. */
  private evict(): void {
    while (this.cache.size > this.max) {
      // Map preserves insertion order, so the first key is the oldest entry.
      const oldestKey = [...this.cache.keys()][0];
      if (oldestKey === undefined) break;
      const entry = this.cache.get(oldestKey);
      if (entry) URL.revokeObjectURL(entry.url);
      this.cache.delete(oldestKey);
    }
  }
}
