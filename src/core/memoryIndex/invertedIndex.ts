/**
 * invertedIndex.ts — In-memory inverted index for keyword and tag search.
 * Provides fast token-based lookups without requiring FTS5.
 * Used as a complement to SQLite persistence for hybrid search.
 */

export interface InvertedIndexEntry {
  id: string;
  score: number;
}

export class InvertedIndex {
  /** Maps token -> Set<memoryId> */
  private index = new Map<string, Set<string>>();
  /** Maps tag -> Set<memoryId> */
  private tagIndex = new Map<string, Set<string>>();

  /** Tokenize text into lowercase tokens. */
  private tokenize(text: string): string[] {
    return text
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 1);
  }

  /** Add a memory to the keyword and tag indexes. */
  add(id: string, content: string, tags: string[]): void {
    // Keyword index
    const tokens = this.tokenize(content);
    for (const token of tokens) {
      if (!this.index.has(token)) {
        this.index.set(token, new Set());
      }
      this.index.get(token)!.add(id);
    }

    // Tag index
    for (const tag of tags) {
      const normalized = tag.toLowerCase().trim();
      if (!normalized) continue;
      if (!this.tagIndex.has(normalized)) {
        this.tagIndex.set(normalized, new Set());
      }
      this.tagIndex.get(normalized)!.add(id);
    }
  }

  /** Remove a memory from all indexes. */
  remove(id: string): void {
    for (const [, idSet] of this.index) {
      idSet.delete(id);
    }
    for (const [, idSet] of this.tagIndex) {
      idSet.delete(id);
    }
  }

  /** Clear all entries for a given set of IDs. */
  removeAll(ids: string[]): void {
    const idSet = new Set(ids);
    for (const [, set] of this.index) {
      for (const id of idSet) set.delete(id);
    }
    for (const [, set] of this.tagIndex) {
      for (const id of idSet) set.delete(id);
    }
  }

  /** Clear the entire index. */
  clear(): void {
    this.index.clear();
    this.tagIndex.clear();
  }

  /** Search by tags. Returns memory IDs that match any of the given tags. */
  searchByTags(tags: string[]): Set<string> {
    const result = new Set<string>();
    for (const tag of tags) {
      const normalized = tag.toLowerCase().trim();
      const ids = this.tagIndex.get(normalized);
      if (ids) {
        for (const id of ids) result.add(id);
      }
    }
    return result;
  }

  /** Search by keyword query. Returns scored results using TF-based ranking. */
  searchByKeyword(query: string, topK: number): InvertedIndexEntry[] {
    const queryTokens = this.tokenize(query);
    if (queryTokens.length === 0) return [];

    const scores = new Map<string, number>();

    for (const token of queryTokens) {
      const ids = this.index.get(token);
      if (ids) {
        // Simple TF scoring: each matching token adds 1/numQueryTokens
        const weight = 1 / queryTokens.length;
        for (const id of ids) {
          scores.set(id, (scores.get(id) ?? 0) + weight);
        }
      }
    }

    const entries: InvertedIndexEntry[] = [];
    for (const [id, score] of scores) {
      entries.push({ id, score });
    }

    entries.sort((a, b) => b.score - a.score);
    return entries.slice(0, topK);
  }
}
