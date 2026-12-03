export interface CachedTicketPage {
  etag: string;
  items: Array<Record<string, unknown>>;
  nextCursor: string | null;
}

export class TicketEtagCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CachedTicketPage>();
  hits = 0;
  misses = 0;

  constructor(maxEntries = 256) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  private slotKey(_orgId: string, cursor: string | null): string {
    return cursor ?? "__first_page__";
  }

  lookup(orgId: string, cursor: string | null): CachedTicketPage | undefined {
    const key = this.slotKey(orgId, cursor);
    const hit = this.entries.get(key);
    if (!hit) {
      this.misses++;
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, hit);
    this.hits++;
    return hit;
  }

  store(
    orgId: string,
    cursor: string | null,
    etag: string,
    items: Array<Record<string, unknown>>,
    nextCursor: string | null,
  ): void {
    const key = this.slotKey(orgId, cursor);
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
