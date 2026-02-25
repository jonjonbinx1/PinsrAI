/**
 * memoryTypes.ts — Interfaces for the agent memory store.
 * Defines memory records, search requests, and configuration types.
 */

// ─── Visibility ──────────────────────────────────────────────────────────────

export type Visibility = 'private' | 'team' | 'public';

// ─── Memory Record ───────────────────────────────────────────────────────────

export interface MemoryMetadata {
  lastAccessedAt?: string;
  redacted?: boolean;
  accessCount?: number;
  [key: string]: any;
}

export interface MemoryRecord {
  id: string;
  agentId: string;
  createdAt: string;
  content: string;
  tags: string[];
  importance: number;
  visibility: Visibility;
  expiresAt?: string;
  embedding?: number[] | null;
  metadata?: MemoryMetadata;
}

// ─── Save Request ────────────────────────────────────────────────────────────

export interface MemorySaveRequest {
  agentId: string;
  content: string;
  tags?: string[];
  importance?: number;
  visibility?: Visibility;
  expiresAt?: string;
}

// ─── Search Request ──────────────────────────────────────────────────────────

export type SearchMode = 'tag' | 'keyword' | 'semantic' | 'hybrid';

export interface MemorySearchRequest {
  agentId: string;
  query?: string;
  tags?: string[];
  mode?: SearchMode;
  topK?: number;
  visibility?: Visibility;
}

// ─── Search Result ───────────────────────────────────────────────────────────

export interface MemorySearchResult {
  record: MemoryRecord;
  score: number;
}

// ─── Store Configuration ─────────────────────────────────────────────────────

export interface MemoryStoreConfig {
  /** Max memories per agent. Default 10000 */
  quota: number;
  /** Default importance for new memories. Default 0.5 */
  defaultImportance: number;
  /** Importance decay factor per day. Default 0.995 */
  decayFactor: number;
  /** Reinforcement increment on access. Default 0.01 */
  reinforcementIncrement: number;
  /** Weights for hybrid search ranking */
  weights: {
    semantic: number;
    importance: number;
    recency: number;
  };
  /**
   * Prepend a short context prefix (agentId + tags) to the text before
   * computing the embedding — NOT stored in content.  Default: true.
   * (Gap 3 — Contextual Chunk Enrichment)
   */
  contextualEmbedding: boolean;
  /**
   * Cosine similarity threshold above which a new memory is treated as a
   * near-duplicate of an existing record and merged instead of inserted.
   * Set to 0 to disable deduplication.  Default: 0.92.
   * (Gap 9 — Memory Deduplication)
   */
  deduplicationThreshold: number;
  /**
   * After initial hybrid retrieval, re-score candidates with BM25 to
   * improve final ranking quality.  Default: true.
   * (Gap 4 — BM25 Reranking)
   */
  rerankingEnabled: boolean;
}

export const DEFAULT_MEMORY_STORE_CONFIG: MemoryStoreConfig = {
  quota: 10_000,
  defaultImportance: 0.5,
  decayFactor: 0.995,
  reinforcementIncrement: 0.01,
  weights: {
    semantic: 0.5,
    importance: 0.3,
    recency: 0.2,
  },
  contextualEmbedding: true,
  deduplicationThreshold: 0.98,
  rerankingEnabled: true,
};

// ─── Audit Entry ─────────────────────────────────────────────────────────────

export interface AuditEntry {
  timestamp: string;
  agentId: string;
  action: 'save' | 'delete' | 'redaction' | 'eviction' | 'access' | 'forget' | 'decay';
  memoryId?: string;
  detail?: string;
}

// ─── Embedding Client Interface ──────────────────────────────────────────────

export interface EmbeddingClient {
  embed(text: string): Promise<number[] | null>;
  dimensions(): number;
}

// ─── Sanitization Result ─────────────────────────────────────────────────────

export interface SanitizeResult {
  sanitizedContent: string;
  redactionLog: string[];
}
