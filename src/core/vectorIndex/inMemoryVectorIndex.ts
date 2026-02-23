export interface VectorSearchResult {
  id: string;
  score: number;
}

/** Simple in-memory vector index fallback. Stores embeddings in a map and does linear scan. */
export class InMemoryVectorIndex {
  private store: Map<string, number[]> = new Map();

  upsert(id: string, embedding: number[]): void {
    this.store.set(id, embedding);
  }

  remove(id: string): void {
    this.store.delete(id);
  }

  removeByPrefix(prefix: string): void {
    for (const k of Array.from(this.store.keys())) {
      if (k.startsWith(prefix)) this.store.delete(k);
    }
  }

  query(embedding: number[], topK: number): VectorSearchResult[] {
    const scored: VectorSearchResult[] = [];
    for (const [id, vec] of this.store.entries()) {
      const score = this.cosineSimilarity(embedding, vec);
      scored.push({ id, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  count(): number {
    return this.store.size;
  }

  close(): void {
    // no-op
  }

  private cosineSimilarity(a: number[], b: number[]): number {
    if (!a || !b || a.length !== b.length || a.length === 0) return 0;
    let dot = 0;
    let magA = 0;
    let magB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      magA += a[i] * a[i];
      magB += b[i] * b[i];
    }
    const denom = Math.sqrt(magA) * Math.sqrt(magB);
    return denom === 0 ? 0 : dot / denom;
  }

  static forAgent(_agentId: string): InMemoryVectorIndex {
    return new InMemoryVectorIndex();
  }
}
