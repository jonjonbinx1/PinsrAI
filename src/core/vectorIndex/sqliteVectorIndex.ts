/**
 * sqliteVectorIndex.ts — SQLite-backed vector index with linear-scan cosine similarity.
 * Stores embeddings as BLOBs in a SQLite table and performs brute-force
 * cosine similarity search. Future: plug in sqlite-vss or similar extension.
 */

import Database from 'better-sqlite3';
import * as path from 'path';
import * as fs from 'fs';
import { agentDir, ensureDir } from '../pinsrPaths';

// ─── Cosine Similarity ──────────────────────────────────────────────────────

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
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

// ─── Encoding helpers ────────────────────────────────────────────────────────

function encodeEmbedding(vec: number[]): Buffer {
  const f64 = new Float64Array(vec);
  return Buffer.from(f64.buffer);
}

function decodeEmbedding(buf: Buffer): number[] {
  const f64 = new Float64Array(buf.buffer, buf.byteOffset, buf.length / 8);
  return Array.from(f64);
}

// ─── Vector Index ────────────────────────────────────────────────────────────

export interface VectorSearchResult {
  id: string;
  score: number;
}

export class SqliteVectorIndex {
  private db: Database.Database;

  constructor(dbPath: string) {
    ensureDir(path.dirname(dbPath));
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.initialize();
  }

  private initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS vectors (
        id TEXT PRIMARY KEY,
        embedding BLOB NOT NULL
      );
    `);
  }

  /** Insert or update a vector. */
  upsert(id: string, embedding: number[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO vectors (id, embedding) VALUES (?, ?)
       ON CONFLICT(id) DO UPDATE SET embedding = excluded.embedding`,
    );
    stmt.run(id, encodeEmbedding(embedding));
  }

  /** Remove a vector by id. */
  remove(id: string): void {
    this.db.prepare('DELETE FROM vectors WHERE id = ?').run(id);
  }

  /** Remove all vectors for ids matching a prefix. */
  removeByPrefix(prefix: string): void {
    this.db.prepare("DELETE FROM vectors WHERE id LIKE ? || '%'").run(prefix);
  }

  /** Linear-scan cosine similarity search. Returns top-K results. */
  query(embedding: number[], topK: number): VectorSearchResult[] {
    const rows = this.db.prepare('SELECT id, embedding FROM vectors').all() as Array<{
      id: string;
      embedding: Buffer;
    }>;

    const scored: VectorSearchResult[] = [];
    for (const row of rows) {
      const vec = decodeEmbedding(row.embedding);
      const score = cosineSimilarity(embedding, vec);
      scored.push({ id: row.id, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  /** Count total vectors stored. */
  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) as cnt FROM vectors').get() as { cnt: number };
    return row.cnt;
  }

  /** Close the database. */
  close(): void {
    this.db.close();
  }

  /**
   * Create a vector index for a specific agent.
   * Stores the vector DB at ~/.pinsrAI/agents/<agentId>/memory/vectors.db
   */
  static forAgent(agentId: string): SqliteVectorIndex {
    const dir = path.join(agentDir(agentId), 'memory');
    ensureDir(dir);
    return new SqliteVectorIndex(path.join(dir, 'vectors.db'));
  }
}
