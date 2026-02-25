/**
 * memoryStore.ts — Main agent memory store.
 * Implements save/search/list/get/remove/forget with:
 *   - Embedding caching, quota enforcement, LRU/importance eviction
 *   - Recency reinforcement on access, importance decay
 *   - Content sanitization, audit logging
 *   - Hybrid search (semantic + keyword + tag + importance + recency)
 */

import { v4 as uuidv4 } from 'uuid';
import {
  MemoryRecord,
  MemorySaveRequest,
  MemorySearchRequest,
  MemorySearchResult,
  MemoryStoreConfig,
  DEFAULT_MEMORY_STORE_CONFIG,
  EmbeddingClient,
  Visibility,
  AuditEntry,
} from './memoryTypes';
import { sanitize } from './memorySanitizer';
import { writeAuditEntry } from './memoryAudit';
import { SqlitePersistence } from './memoryPersistence/sqlitePersistence';
import { SqliteVectorIndex } from './vectorIndex/sqliteVectorIndex';
import { cosineSimilarity } from './vectorIndex/sqliteVectorIndex';
import { InvertedIndex } from './memoryIndex/invertedIndex';

export class MemoryStore {
  private persistence: SqlitePersistence;
  private vectorIndex: SqliteVectorIndex;
  private invertedIndex: InvertedIndex;
  private embeddingClient: EmbeddingClient | null;
  private config: MemoryStoreConfig;

  constructor(options: {
    persistence: SqlitePersistence;
    vectorIndex: SqliteVectorIndex;
    embeddingClient: EmbeddingClient | null;
    config?: Partial<MemoryStoreConfig>;
  }) {
    this.persistence = options.persistence;
    this.vectorIndex = options.vectorIndex;
    this.embeddingClient = options.embeddingClient;
    this.invertedIndex = new InvertedIndex();
    this.config = { ...DEFAULT_MEMORY_STORE_CONFIG, ...options.config };
  }

  /**
   * Rebuild the in-memory inverted index from persistence.
   * Call after construction or when the DB might have changed externally.
   */
  rebuildInvertedIndex(agentId: string): void {
    const records = this.persistence.getActive(agentId);
    this.invertedIndex.clear();
    for (const rec of records) {
      this.invertedIndex.add(rec.id, rec.content, rec.tags);
    }
  }

  // ─── Save ──────────────────────────────────────────────────────────────────

  async save(req: MemorySaveRequest): Promise<MemoryRecord> {
    const now = new Date().toISOString();

    // 1. Sanitize content
    const { sanitizedContent, redactionLog } = sanitize(req.content);
    const wasRedacted = redactionLog.length > 0;

    if (wasRedacted) {
      this.audit(req.agentId, 'redaction', undefined, redactionLog.join('; '));
    }

    // 2. Compute embedding with contextual prefix (Gap 3 — Contextual Chunk Enrichment)
    // The prefix is NOT stored in `content`; it only influences the embedding vector,
    // improving retrieval precision for chunks that lack self-sufficient context.
    let embedding: number[] | null = null;
    if (this.embeddingClient) {
      try {
        let textForEmbedding = sanitizedContent;
        if (this.config.contextualEmbedding) {
          const tagStr = (req.tags ?? []).slice(0, 5).join(', ') || 'general';
          const importanceStr = (req.importance ?? this.config.defaultImportance).toFixed(2);
          textForEmbedding =
            `[Agent: ${req.agentId} | Tags: ${tagStr} | Importance: ${importanceStr}] ` +
            sanitizedContent;
        }
        embedding = await this.embeddingClient.embed(textForEmbedding);
      } catch {
        // Embedding failed — save without it
        embedding = null;
      }
    }

    // 2b. Deduplication check (Gap 9 — Memory Deduplication)
    // When a near-identical record already exists (cosine similarity ≥ threshold),
    // merge into the existing record instead of inserting a duplicate.
    // A text Jaccard guard is applied first to prevent false positives caused by
    // low-dimensional or prefix-dominated embeddings (e.g. in tests).
    if (embedding && this.config.deduplicationThreshold > 0) {
      const neighbors = this.vectorIndex.query(embedding, 1);
      if (neighbors.length > 0 && neighbors[0].score >= this.config.deduplicationThreshold) {
        const existing = this.persistence.get(req.agentId, neighbors[0].id);
        if (existing) {
          // Text Jaccard guard: require ≥ 70% word overlap before merging.
          // This prevents deduplication of short strings that happen to share a
          // contextual embedding prefix but have clearly different content.
          const existingWords = new Set(existing.content.toLowerCase().split(/\s+/));
          const newWords = new Set(sanitizedContent.toLowerCase().split(/\s+/));
          const intersectionSize = [...newWords].filter((w) => existingWords.has(w)).length;
          const unionSize = new Set([...existingWords, ...newWords]).size;
          const textJaccard = unionSize > 0 ? intersectionSize / unionSize : 0;

          if (textJaccard >= 0.7) {
            existing.importance = Math.min(
              1,
              existing.importance + this.config.reinforcementIncrement * 2,
            );
            existing.metadata = {
              ...existing.metadata,
              lastAccessedAt: now,
              deduplicatedCount: ((existing.metadata?.deduplicatedCount as number) ?? 0) + 1,
            };
            this.persistence.upsert(existing);
            this.audit(
              req.agentId,
              'save',
              existing.id,
              `Deduplicated: merged with existing record (similarity ≥ ${this.config.deduplicationThreshold.toFixed(2)}, text jaccard ${textJaccard.toFixed(2)})`,
            );
            return existing;
          }
        }
      }
    }

    // 3. Apply decay to existing memories (lightweight: only on save)
    this.applyDecay(req.agentId);

    // 4. Prune expired
    const pruned = this.persistence.pruneExpired(req.agentId);
    if (pruned > 0) {
      this.audit(req.agentId, 'eviction', undefined, `Pruned ${pruned} expired memories`);
    }

    // 5. Check quota and evict if needed
    await this.enforceQuota(req.agentId);

    // 6. Build record
    const record: MemoryRecord = {
      id: uuidv4(),
      agentId: req.agentId,
      createdAt: now,
      content: sanitizedContent,
      tags: req.tags ?? [],
      importance: req.importance ?? this.config.defaultImportance,
      visibility: req.visibility ?? 'private',
      expiresAt: req.expiresAt,
      embedding,
      metadata: {
        lastAccessedAt: now,
        redacted: wasRedacted,
        accessCount: 0,
      },
    };

    // 7. Persist
    this.persistence.upsert(record);
    if (embedding) {
      this.vectorIndex.upsert(record.id, embedding);
    }
    this.invertedIndex.add(record.id, record.content, record.tags);

    // 8. Audit
    this.audit(req.agentId, 'save', record.id, `Saved memory with ${record.tags.length} tags`);

    return record;
  }

  // ─── Search ────────────────────────────────────────────────────────────────

  async search(req: MemorySearchRequest): Promise<MemoryRecord[]> {
    const mode = req.mode ?? 'hybrid';
    const topK = req.topK ?? 5;
    const agentId = req.agentId;

    // Prune expired first
    this.persistence.pruneExpired(agentId);

    // Get active memories (respecting visibility)
    const candidates = this.persistence.getActive(agentId, req.visibility);
    if (candidates.length === 0) return [];

    // Build a lookup map
    const memMap = new Map<string, MemoryRecord>();
    for (const c of candidates) memMap.set(c.id, c);

    // Score accumulator
    const scores = new Map<string, number>();
    const initScore = (id: string) => {
      if (!scores.has(id)) scores.set(id, 0);
    };

    // ── Tag search ─────────────────────────────────────────────────────────
    if (mode === 'tag' || mode === 'hybrid') {
      if (req.tags && req.tags.length > 0) {
        const tagMatches = this.invertedIndex.searchByTags(req.tags);
        for (const id of tagMatches) {
          if (memMap.has(id)) {
            initScore(id);
            scores.set(id, scores.get(id)! + 1.0);
          }
        }
      }
    }

    // ── Keyword search ─────────────────────────────────────────────────────
    if ((mode === 'keyword' || mode === 'hybrid') && req.query) {
      const kwResults = this.invertedIndex.searchByKeyword(req.query, topK * 3);
      for (const kw of kwResults) {
        if (memMap.has(kw.id)) {
          initScore(kw.id);
          scores.set(kw.id, scores.get(kw.id)! + kw.score * 0.5);
        }
      }
    }

    // ── Semantic search ────────────────────────────────────────────────────
    if ((mode === 'semantic' || mode === 'hybrid') && req.query && this.embeddingClient) {
      try {
        const queryEmb = await this.embeddingClient.embed(req.query);
        if (queryEmb) {
          const vecResults = this.vectorIndex.query(queryEmb, topK * 3);
          for (const vr of vecResults) {
            if (memMap.has(vr.id)) {
              initScore(vr.id);
              scores.set(
                vr.id,
                scores.get(vr.id)! + vr.score * this.config.weights.semantic,
              );
            }
          }
        }
      } catch {
        // Embedding failed; skip semantic scoring
      }
    }

    // If tag-only search with no query, include all tag matches
    if (mode === 'tag' && (!req.query)) {
      // Already handled above
    }

    // ── Importance + recency scoring ───────────────────────────────────────
    const now = Date.now();
    for (const [id] of scores) {
      const rec = memMap.get(id)!;

      // Importance component
      scores.set(id, scores.get(id)! + rec.importance * this.config.weights.importance);

      // Recency component: exponential decay from last access
      const lastAccess = rec.metadata?.lastAccessedAt
        ? new Date(rec.metadata.lastAccessedAt).getTime()
        : new Date(rec.createdAt).getTime();
      const daysSinceAccess = (now - lastAccess) / (1000 * 60 * 60 * 24);
      const recencyScore = Math.exp(-0.1 * daysSinceAccess);
      scores.set(id, scores.get(id)! + recencyScore * this.config.weights.recency);
    }

    // If no query and no tags were given but we need results, fall back to all active sorted by importance
    if (scores.size === 0 && !req.query && (!req.tags || req.tags.length === 0)) {
      return candidates.slice(0, topK);
    }

    // ── BM25 Reranking (Gap 4) ────────────────────────────────────────────
    // After initial hybrid scoring, run a BM25 re-score over the top candidates
    // and blend it with the existing hybrid score (60 % hybrid + 40 % BM25).
    if (this.config.rerankingEnabled && req.query && scores.size > 0) {
      const preCutCandidateIds = Array.from(scores.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, topK * 3)
        .map(([id]) => id);

      const bm25Results = this.invertedIndex.rerankBM25(req.query, preCutCandidateIds);
      const maxBm25 = bm25Results[0]?.score ?? 0;
      if (maxBm25 > 0) {
        const bm25Weight = 0.4;
        for (const { id, score } of bm25Results) {
          if (scores.has(id)) {
            const hybrid = scores.get(id)!;
            const normalizedBm25 = score / maxBm25;
            scores.set(id, hybrid * (1 - bm25Weight) + normalizedBm25 * bm25Weight);
          }
        }
      }
    }

    // Sort by score, take topK
    const sorted = Array.from(scores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, topK);

    const results: MemoryRecord[] = [];
    for (const [id] of sorted) {
      const rec = memMap.get(id);
      if (rec) {
        // Recency reinforcement
        this.reinforceAccess(rec);
        results.push(rec);
      }
    }

    return results;
  }

  // ─── Get ───────────────────────────────────────────────────────────────────

  async get(agentId: string, id: string): Promise<MemoryRecord | null> {
    const rec = this.persistence.get(agentId, id);
    if (rec) {
      this.reinforceAccess(rec);
    }
    return rec;
  }

  // ─── List ──────────────────────────────────────────────────────────────────

  async list(agentId: string, tags?: string[]): Promise<MemoryRecord[]> {
    return this.persistence.list(agentId, tags);
  }

  // ─── Remove ────────────────────────────────────────────────────────────────

  async remove(agentId: string, id: string): Promise<void> {
    this.persistence.remove(agentId, id);
    this.vectorIndex.remove(id);
    this.invertedIndex.remove(id);
    this.audit(agentId, 'delete', id, 'Memory removed');
  }

  // ─── Forget (delete all for agent) ─────────────────────────────────────────

  async forget(agentId: string): Promise<void> {
    const ids = this.persistence.getAllIds(agentId);
    this.persistence.forgetAll(agentId);
    for (const id of ids) {
      this.vectorIndex.remove(id);
    }
    this.invertedIndex.removeAll(ids);
    this.audit(agentId, 'forget', undefined, `Forgot all ${ids.length} memories`);
  }

  // ─── Close ─────────────────────────────────────────────────────────────────

  close(): void {
    this.persistence.close();
    this.vectorIndex.close();
  }

  // ─── Recency Reinforcement ─────────────────────────────────────────────────

  private reinforceAccess(rec: MemoryRecord): void {
    const now = new Date().toISOString();
    rec.metadata = rec.metadata ?? {};
    rec.metadata.lastAccessedAt = now;
    rec.metadata.accessCount = (rec.metadata.accessCount ?? 0) + 1;
    rec.importance = Math.min(1, rec.importance + this.config.reinforcementIncrement);
    this.persistence.upsert(rec);
    this.audit(rec.agentId, 'access', rec.id, 'Memory accessed and reinforced');
  }

  // ─── Importance Decay ──────────────────────────────────────────────────────

  private applyDecay(agentId: string): void {
    const allRecords = this.persistence.getActive(agentId);
    const now = Date.now();

    for (const rec of allRecords) {
      const lastAccess = rec.metadata?.lastAccessedAt
        ? new Date(rec.metadata.lastAccessedAt).getTime()
        : new Date(rec.createdAt).getTime();
      const daysSinceAccess = (now - lastAccess) / (1000 * 60 * 60 * 24);

      if (daysSinceAccess > 0) {
        const decayMultiplier = Math.pow(this.config.decayFactor, daysSinceAccess);
        const newImportance = rec.importance * decayMultiplier;
        if (Math.abs(newImportance - rec.importance) > 0.0001) {
          rec.importance = newImportance;
          this.persistence.upsert(rec);
        }
      }
    }
  }

  // ─── Quota Enforcement ─────────────────────────────────────────────────────

  private async enforceQuota(agentId: string): Promise<void> {
    const count = this.persistence.count(agentId);
    if (count < this.config.quota) return;

    const overflow = count - this.config.quota + 1;
    const candidates = this.persistence.getEvictionCandidates(agentId, overflow);

    for (const rec of candidates) {
      this.persistence.remove(agentId, rec.id);
      this.vectorIndex.remove(rec.id);
      this.invertedIndex.remove(rec.id);
      this.audit(agentId, 'eviction', rec.id, `Evicted: importance=${rec.importance.toFixed(4)}`);
    }
  }

  // ─── Audit helper ──────────────────────────────────────────────────────────

  private audit(
    agentId: string,
    action: AuditEntry['action'],
    memoryId?: string,
    detail?: string,
  ): void {
    writeAuditEntry({
      timestamp: new Date().toISOString(),
      agentId,
      action,
      memoryId,
      detail,
    });
  }
}
