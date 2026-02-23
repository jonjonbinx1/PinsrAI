import { MemoryRecord, Visibility } from '../memoryTypes';

/** Simple in-memory persistence fallback used when SQLite fails to initialize. */
export class InMemoryPersistence {
  private records: Map<string, MemoryRecord> = new Map();

  upsert(record: MemoryRecord): void {
    this.records.set(record.id, record);
  }

  get(agentId: string, id: string): MemoryRecord | null {
    const rec = this.records.get(id) || null;
    return rec && rec.agentId === agentId ? rec : null;
  }

  list(agentId: string, tags?: string[]): MemoryRecord[] {
    const all = Array.from(this.records.values()).filter((r) => r.agentId === agentId);
    if (!tags || tags.length === 0) return all.sort((a, b) => b.importance - a.importance);
    return all.filter((r) => tags.some((t) => (r.tags || []).includes(t)));
  }

  keywordSearch(agentId: string, query: string, topK: number): MemoryRecord[] {
    if (!query) return this.list(agentId).slice(0, topK);
    const q = query.toLowerCase();
    const matched = Array.from(this.records.values()).filter(
      (r) => r.agentId === agentId && r.content.toLowerCase().includes(q),
    );
    return matched.slice(0, topK);
  }

  remove(agentId: string, id: string): void {
    const rec = this.records.get(id);
    if (rec && rec.agentId === agentId) this.records.delete(id);
  }

  forgetAll(agentId: string): void {
    for (const [k, v] of Array.from(this.records.entries())) {
      if (v.agentId === agentId) this.records.delete(k);
    }
  }

  count(agentId: string): number {
    return Array.from(this.records.values()).filter((r) => r.agentId === agentId).length;
  }

  pruneExpired(agentId: string): number {
    const now = new Date().toISOString();
    let removed = 0;
    for (const [k, v] of Array.from(this.records.entries())) {
      if (v.agentId === agentId && v.expiresAt && v.expiresAt < now) {
        this.records.delete(k);
        removed++;
      }
    }
    return removed;
  }

  getEvictionCandidates(agentId: string, count: number) {
    const arr = Array.from(this.records.values()).filter((r) => r.agentId === agentId);
    arr.sort((a, b) => a.importance - b.importance);
    return arr.slice(0, count);
  }

  getAllIds(agentId: string): string[] {
    return Array.from(this.records.values()).filter((r) => r.agentId === agentId).map((r) => r.id);
  }

  getActive(agentId: string, visibility?: Visibility): MemoryRecord[] {
    const now = new Date().toISOString();
    let arr = Array.from(this.records.values()).filter((r) => r.agentId === agentId);
    arr = arr.filter((r) => !r.expiresAt || r.expiresAt >= now);
    if (visibility) arr = arr.filter((r) => r.visibility === visibility);
    arr.sort((a, b) => b.importance - a.importance);
    return arr;
  }

  close(): void {
    // no-op for memory
  }

  static forAgent(_agentId: string): InMemoryPersistence {
    return new InMemoryPersistence();
  }
}
