export interface CachedEventPage {
  etag: string;
  items: Array<Record<string, unknown>>;
  nextCursor: string | null;
}

export class EventsEtagCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CachedEventPage>();
  hits = 0;
  misses = 0;

  constructor(maxEntries = 256) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  private slotKey(_tenantId: string, cursor: string | null): string {
    return cursor ?? "__first_page__";
  }

  lookup(tenantId: string, cursor: string | null): CachedEventPage | undefined {
    const key = this.slotKey(tenantId, cursor);
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits++;
    return entry;
  }

  store(
    tenantId: string,
    cursor: string | null,
    etag: string,
    items: Array<Record<string, unknown>>,
    nextCursor: string | null,
  ): void {
    const key = this.slotKey(tenantId, cursor);
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, { etag, items: [...items], nextCursor });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
      else break;
    }
  }

  clear(): void {
    this.entries.clear();
  }

  stats(): { entries: number; hits: number; misses: number } {
    return { entries: this.entries.size, hits: this.hits, misses: this.misses };
  }
}
