/**
 * sqlitePersistence.ts — SQLite persistence layer for agent memories.
 * Stores memory records with optional FTS (full-text search) via SQLite FTS5.
 *
 * All memory data lives at ~/.pinsrAI/agents/<agentId>/memory/memories.db
 */

import Database from 'better-sqlite3';
import * as path from 'path';
import { agentDir, ensureDir } from '../pinsrPaths';
import { MemoryRecord, Visibility } from '../memoryTypes';

export class SqlitePersistence {
  private db: Database.Database;
  private hasFTS: boolean = false;

  constructor(dbPath: string) {
    ensureDir(path.dirname(dbPath));
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.initialize();
  }

  private initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        agentId TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        importance REAL NOT NULL DEFAULT 0.5,
        visibility TEXT NOT NULL DEFAULT 'private',
        expiresAt TEXT,
        metadata TEXT DEFAULT '{}',
        UNIQUE(id)
      );

      CREATE INDEX IF NOT EXISTS idx_memories_agent ON memories(agentId);
      CREATE INDEX IF NOT EXISTS idx_memories_importance ON memories(importance);
      CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(createdAt);
      CREATE INDEX IF NOT EXISTS idx_memories_expires ON memories(expiresAt);
    `);

    // Try to create FTS5 virtual table
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
          id,
          content,
          tags,
          content='memories',
          content_rowid='rowid'
        );
      `);
      this.hasFTS = true;
    } catch {
      // FTS5 not available; keyword search falls back to LIKE queries
      this.hasFTS = false;
    }
  }

  /** Insert or update a memory record. */
  upsert(record: MemoryRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO memories (id, agentId, createdAt, content, tags, importance, visibility, expiresAt, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        content = excluded.content,
        tags = excluded.tags,
        importance = excluded.importance,
        visibility = excluded.visibility,
        expiresAt = excluded.expiresAt,
        metadata = excluded.metadata
    `);

    stmt.run(
      record.id,
      record.agentId,
      record.createdAt,
      record.content,
      JSON.stringify(record.tags),
      record.importance,
      record.visibility,
      record.expiresAt ?? null,
      JSON.stringify(record.metadata ?? {}),
    );

    // Update FTS index
    if (this.hasFTS) {
      try {
        this.db
          .prepare('INSERT OR REPLACE INTO memories_fts (id, content, tags) VALUES (?, ?, ?)')
          .run(record.id, record.content, record.tags.join(' '));
      } catch {
        // Non-fatal
      }
    }
  }

  /** Get a single memory by id and agentId. */
  get(agentId: string, id: string): MemoryRecord | null {
    const row = this.db
      .prepare('SELECT * FROM memories WHERE id = ? AND agentId = ?')
      .get(id, agentId) as any;
    return row ? this.rowToRecord(row) : null;
  }

  /** List all memories for an agent, optionally filtered by tags. */
  list(agentId: string, tags?: string[]): MemoryRecord[] {
    let rows: any[];
    if (tags && tags.length > 0) {
      // Filter by tags: check if record tags contain any of the given tags
      rows = this.db
        .prepare('SELECT * FROM memories WHERE agentId = ? ORDER BY importance DESC, createdAt DESC')
        .all(agentId);
      rows = rows.filter((row) => {
        const recordTags: string[] = JSON.parse(row.tags);
        return tags.some((t) => recordTags.includes(t));
      });
    } else {
      rows = this.db
        .prepare('SELECT * FROM memories WHERE agentId = ? ORDER BY importance DESC, createdAt DESC')
        .all(agentId);
    }
    return rows.map((r) => this.rowToRecord(r));
  }

  /** Keyword search using FTS5 or LIKE fallback. */
  keywordSearch(agentId: string, query: string, topK: number): MemoryRecord[] {
    let rows: any[];

    if (this.hasFTS && query) {
      try {
        // FTS5 search
        rows = this.db
          .prepare(
            `SELECT m.* FROM memories m
             JOIN memories_fts f ON m.id = f.id
             WHERE f.memories_fts MATCH ? AND m.agentId = ?
             LIMIT ?`,
          )
          .all(query, agentId, topK);
        return rows.map((r) => this.rowToRecord(r));
      } catch {
        // FTS match failed (bad syntax), fall through to LIKE
      }
    }

    // LIKE fallback
    const likeQuery = `%${query}%`;
    rows = this.db
      .prepare(
        'SELECT * FROM memories WHERE agentId = ? AND content LIKE ? ORDER BY importance DESC LIMIT ?',
      )
      .all(agentId, likeQuery, topK);
    return rows.map((r) => this.rowToRecord(r));
  }

  /** Remove a memory by id. */
  remove(agentId: string, id: string): void {
    this.db.prepare('DELETE FROM memories WHERE id = ? AND agentId = ?').run(id, agentId);
    if (this.hasFTS) {
      try {
        this.db.prepare('DELETE FROM memories_fts WHERE id = ?').run(id);
      } catch {
        // Non-fatal
      }
    }
  }

  /** Delete all memories for an agent. */
  forgetAll(agentId: string): void {
    const ids = this.db
      .prepare('SELECT id FROM memories WHERE agentId = ?')
      .all(agentId) as Array<{ id: string }>;
    this.db.prepare('DELETE FROM memories WHERE agentId = ?').run(agentId);
    if (this.hasFTS) {
      for (const { id } of ids) {
        try {
          this.db.prepare('DELETE FROM memories_fts WHERE id = ?').run(id);
        } catch {
          // Non-fatal
        }
      }
    }
  }

  /** Count memories for an agent. */
  count(agentId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) as cnt FROM memories WHERE agentId = ?')
      .get(agentId) as { cnt: number };
    return row.cnt;
  }

  /** Remove expired memories. Returns count of pruned records. */
  pruneExpired(agentId: string): number {
    const now = new Date().toISOString();
    const expired = this.db
      .prepare('SELECT id FROM memories WHERE agentId = ? AND expiresAt IS NOT NULL AND expiresAt < ?')
      .all(agentId, now) as Array<{ id: string }>;

    if (expired.length > 0) {
      this.db
        .prepare('DELETE FROM memories WHERE agentId = ? AND expiresAt IS NOT NULL AND expiresAt < ?')
        .run(agentId, now);
      if (this.hasFTS) {
        for (const { id } of expired) {
          try {
            this.db.prepare('DELETE FROM memories_fts WHERE id = ?').run(id);
          } catch {
            // Non-fatal
          }
        }
      }
    }
    return expired.length;
  }

  /** Get memories to evict: lowest importance, then oldest lastAccessedAt. */
  getEvictionCandidates(agentId: string, count: number): MemoryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM memories WHERE agentId = ?
         ORDER BY importance ASC,
         json_extract(metadata, '$.lastAccessedAt') ASC
         LIMIT ?`,
      )
      .all(agentId, count);
    return (rows as any[]).map((r) => this.rowToRecord(r));
  }

  /** Get all memory IDs for an agent (used for decay). */
  getAllIds(agentId: string): string[] {
    const rows = this.db
      .prepare('SELECT id FROM memories WHERE agentId = ?')
      .all(agentId) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /** Get all non-expired memories for an agent (for search). */
  getActive(agentId: string, visibility?: Visibility): MemoryRecord[] {
    const now = new Date().toISOString();
    let sql = 'SELECT * FROM memories WHERE agentId = ? AND (expiresAt IS NULL OR expiresAt >= ?)';
    const params: any[] = [agentId, now];

    if (visibility) {
      sql += ' AND visibility = ?';
      params.push(visibility);
    }

    sql += ' ORDER BY importance DESC';
    const rows = this.db.prepare(sql).all(...params);
    return (rows as any[]).map((r) => this.rowToRecord(r));
  }

  /** Close the database. */
  close(): void {
    this.db.close();
  }

  // ─── Row mapping ─────────────────────────────────────────────────────────

  private rowToRecord(row: any): MemoryRecord {
    return {
      id: row.id,
      agentId: row.agentId,
      createdAt: row.createdAt,
      content: row.content,
      tags: JSON.parse(row.tags || '[]'),
      importance: row.importance,
      visibility: row.visibility as Visibility,
      expiresAt: row.expiresAt ?? undefined,
      metadata: JSON.parse(row.metadata || '{}'),
    };
  }

  // ─── Factory ─────────────────────────────────────────────────────────────

  static forAgent(agentId: string): SqlitePersistence {
    const dir = path.join(agentDir(agentId), 'memory');
    ensureDir(dir);
    return new SqlitePersistence(path.join(dir, 'memories.db'));
  }
}
