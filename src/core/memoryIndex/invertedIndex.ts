/**
 * invertedIndex.ts — In-memory inverted index for keyword and tag search.
 * Provides fast token-based lookups without requiring FTS5.
 * Used as a complement to SQLite persistence for hybrid search.
 *
 * Extended for Gap 4 (BM25 Reranking): tracks per-document term frequencies
 * and document lengths so that callers can run a BM25 re-score pass over an
 * initial hybrid candidate set.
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
  /**
   * Maps token -> (docId -> termFrequency).
   * Tracked separately from `index` to support BM25 TF scoring.
   */
  private termFreqMap = new Map<string, Map<string, number>>();
  /** Maps docId -> number of tokens (document length for BM25 avgdl). */
  private docLengths = new Map<string, number>();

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
    // Keyword index + BM25 term-frequency tracking
    const tokens = this.tokenize(content);

    // Count per-term occurrences in this document.
    const localFreq = new Map<string, number>();
    for (const token of tokens) {
      localFreq.set(token, (localFreq.get(token) ?? 0) + 1);
    }

    for (const [token, count] of localFreq) {
      // Document-presence index
      if (!this.index.has(token)) this.index.set(token, new Set());
      this.index.get(token)!.add(id);

      // Term-frequency tracking
      if (!this.termFreqMap.has(token)) this.termFreqMap.set(token, new Map());
      this.termFreqMap.get(token)!.set(id, count);
    }

    this.docLengths.set(id, tokens.length);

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
    for (const [, tfMap] of this.termFreqMap) {
      tfMap.delete(id);
    }
    this.docLengths.delete(id);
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
    for (const [, tfMap] of this.termFreqMap) {
      for (const id of idSet) tfMap.delete(id);
    }
    for (const id of idSet) this.docLengths.delete(id);
  }

  /** Clear the entire index. */
  clear(): void {
    this.index.clear();
    this.tagIndex.clear();
    this.termFreqMap.clear();
    this.docLengths.clear();
  }

  // ─── BM25 support ──────────────────────────────────────────────────────────

  /** Total number of indexed documents. */
  size(): number {
    return this.docLengths.size;
  }

  /** Number of documents that contain the given token. */
  documentFrequency(token: string): number {
    return this.index.get(token)?.size ?? 0;
  }

  /** Average document length across all indexed documents. */
  private averageDocLength(): number {
    if (this.docLengths.size === 0) return 0;
    let total = 0;
    for (const len of this.docLengths.values()) total += len;
    return total / this.docLengths.size;
  }

  /**
   * Compute a BM25 score for a single document against a pre-tokenized query.
   * Parameters: k1 = 1.5, b = 0.75 (standard Elasticsearch defaults).
   */
  bm25Score(queryTokens: string[], docId: string): number {
    const N = this.docLengths.size;
    if (N === 0) return 0;
    const dl = this.docLengths.get(docId) ?? 0;
    const avgdl = this.averageDocLength();
    const k1 = 1.5;
    const b = 0.75;

    let score = 0;
    for (const token of queryTokens) {
      const df = this.documentFrequency(token);
      if (df === 0) continue;
      const tf = this.termFreqMap.get(token)?.get(docId) ?? 0;
      if (tf === 0) continue;
      // Robertson-Sparck Jones smoothed IDF
      const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);
      const tfNorm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / (avgdl || 1))));
      score += idf * tfNorm;
    }
    return score;
  }

  /**
   * Re-rank a set of candidate document IDs using BM25 and return them
   * sorted by BM25 score descending.  Documents with no BM25 signal (score 0)
   * keep their original relative order at the bottom.
   */
  rerankBM25(query: string, candidateIds: string[]): Array<{ id: string; score: number }> {
    const queryTokens = this.tokenize(query);
    if (queryTokens.length === 0 || candidateIds.length === 0) {
      return candidateIds.map((id) => ({ id, score: 0 }));
    }

    const results: Array<{ id: string; score: number }> = [];
    for (const id of candidateIds) {
      results.push({ id, score: this.bm25Score(queryTokens, id) });
    }
    results.sort((a, b) => b.score - a.score);
    return results;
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
