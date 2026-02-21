/**
 * memoryStore.test.ts — Unit tests for the agent memory store.
 * Covers: save, retrieve, tag search, keyword search, semantic search,
 *         quota eviction, sanitizer redaction, recency reinforcement,
 *         importance decay, TTL, forget.
 *
 * All tests use mock embeddings — no external API keys required.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { MemoryStore } from '../src/core/memoryStore';
import { SqlitePersistence } from '../src/core/memoryPersistence/sqlitePersistence';
import { SqliteVectorIndex } from '../src/core/vectorIndex/sqliteVectorIndex';
import { cosineSimilarity } from '../src/core/vectorIndex/sqliteVectorIndex';
import { InvertedIndex } from '../src/core/memoryIndex/invertedIndex';
import { MockEmbeddingClient } from '../src/core/embeddingClient';
import { sanitize, containsSensitive } from '../src/core/memorySanitizer';
import { writeAuditEntry, readAuditLog } from '../src/core/memoryAudit';
import { MemoryRecord, DEFAULT_MEMORY_STORE_CONFIG } from '../src/core/memoryTypes';

// ─── Test Helpers ────────────────────────────────────────────────────────────

const TEST_AGENT_ID = 'test-agent-memory-unit';

function tmpDir(): string {
  const dir = path.join(os.tmpdir(), `pinsrai-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function createTestStore(dir: string, config?: Partial<typeof DEFAULT_MEMORY_STORE_CONFIG>) {
  const dbDir = path.join(dir, 'memory');
  fs.mkdirSync(dbDir, { recursive: true });

  const persistence = new SqlitePersistence(path.join(dbDir, 'memories.db'));
  const vectorIndex = new SqliteVectorIndex(path.join(dbDir, 'vectors.db'));
  const embeddingClient = new MockEmbeddingClient();

  const store = new MemoryStore({
    persistence,
    vectorIndex,
    embeddingClient,
    config,
  });

  return { store, persistence, vectorIndex, embeddingClient };
}

function cleanup(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort
  }
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('MemoryStore', () => {
  let dir: string;
  let store: MemoryStore;
  let persistence: SqlitePersistence;
  let vectorIndex: SqliteVectorIndex;

  beforeEach(() => {
    dir = tmpDir();
    const ctx = createTestStore(dir);
    store = ctx.store;
    persistence = ctx.persistence;
    vectorIndex = ctx.vectorIndex;
  });

  afterEach(() => {
    store.close();
    cleanup(dir);
  });

  // ── Save + Retrieve by ID ──────────────────────────────────────────────

  it('should save a memory and retrieve it by id', async () => {
    const record = await store.save({
      agentId: TEST_AGENT_ID,
      content: 'User prefers dark mode',
      tags: ['preferences', 'ui'],
      importance: 0.8,
      visibility: 'private',
    });

    expect(record.id).toBeTruthy();
    expect(record.content).toBe('User prefers dark mode');
    expect(record.tags).toEqual(['preferences', 'ui']);
    expect(record.importance).toBeCloseTo(0.8, 1);
    expect(record.visibility).toBe('private');
    expect(record.embedding).toBeTruthy();
    expect(record.metadata?.redacted).toBe(false);

    // Retrieve by id
    const retrieved = await store.get(TEST_AGENT_ID, record.id);
    expect(retrieved).not.toBeNull();
    expect(retrieved!.content).toBe('User prefers dark mode');
  });

  // ── Tag Search ─────────────────────────────────────────────────────────

  it('should find memories by tag search', async () => {
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'User likes TypeScript',
      tags: ['language', 'typescript'],
    });
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'User likes Python',
      tags: ['language', 'python'],
    });
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'User prefers VS Code',
      tags: ['editor'],
    });

    // Rebuild inverted index
    store.rebuildInvertedIndex(TEST_AGENT_ID);

    const results = await store.search({
      agentId: TEST_AGENT_ID,
      tags: ['typescript'],
      mode: 'tag',
      topK: 10,
    });

    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.content.includes('TypeScript'))).toBe(true);
  });

  // ── Keyword Search ─────────────────────────────────────────────────────

  it('should find memories by keyword search', async () => {
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'The project uses React and Next.js for the frontend',
      tags: ['tech-stack'],
    });
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'Backend is built with Node.js and Express',
      tags: ['tech-stack'],
    });

    store.rebuildInvertedIndex(TEST_AGENT_ID);

    const results = await store.search({
      agentId: TEST_AGENT_ID,
      query: 'React frontend',
      mode: 'keyword',
      topK: 5,
    });

    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results[0].content).toContain('React');
  });

  // ── Semantic Search ────────────────────────────────────────────────────

  it('should find memories by semantic search', async () => {
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'User prefers single-fence markdown prompts for code formatting',
      tags: ['prompt-formatting'],
    });
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'Database uses PostgreSQL in production',
      tags: ['infrastructure'],
    });

    const results = await store.search({
      agentId: TEST_AGENT_ID,
      query: 'how user likes prompts',
      mode: 'semantic',
      topK: 5,
    });

    expect(results.length).toBeGreaterThanOrEqual(1);
    // The mock embedding should rank the prompt-formatting memory higher
    // since it shares more character-level overlap
  });

  // ── Hybrid Search ──────────────────────────────────────────────────────

  it('should combine results in hybrid search', async () => {
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'Weekly standup meetings are on Monday at 9am',
      tags: ['meetings', 'schedule'],
      importance: 0.7,
    });
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'The project deadline is March 15',
      tags: ['schedule', 'deadline'],
      importance: 0.9,
    });

    store.rebuildInvertedIndex(TEST_AGENT_ID);

    const results = await store.search({
      agentId: TEST_AGENT_ID,
      query: 'schedule',
      tags: ['schedule'],
      mode: 'hybrid',
      topK: 10,
    });

    expect(results.length).toBe(2);
  });

  // ── Quota Eviction ─────────────────────────────────────────────────────

  it('should evict lowest importance memory when quota exceeded', async () => {
    // Create store with tiny quota
    const ctx = createTestStore(tmpDir(), { quota: 3 });
    const smallStore = ctx.store;

    await smallStore.save({
      agentId: TEST_AGENT_ID,
      content: 'Low importance memory',
      importance: 0.1,
    });
    await smallStore.save({
      agentId: TEST_AGENT_ID,
      content: 'Medium importance memory',
      importance: 0.5,
    });
    await smallStore.save({
      agentId: TEST_AGENT_ID,
      content: 'High importance memory',
      importance: 0.9,
    });

    // This should trigger eviction
    await smallStore.save({
      agentId: TEST_AGENT_ID,
      content: 'New memory that triggers eviction',
      importance: 0.7,
    });

    const all = await smallStore.list(TEST_AGENT_ID);
    // Should be at most 3 (quota)
    expect(all.length).toBeLessThanOrEqual(3);

    // The low importance memory should have been evicted
    const contents = all.map((r) => r.content);
    expect(contents).not.toContain('Low importance memory');

    smallStore.close();
  });

  // ── Sanitizer Redaction ────────────────────────────────────────────────

  it('should redact API keys from content', async () => {
    const record = await store.save({
      agentId: TEST_AGENT_ID,
      content: 'My OpenAI key is sk-abcdefghijklmnopqrstuvwxyz123456',
      tags: ['secrets'],
    });

    expect(record.content).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
    expect(record.content).toContain('[REDACTED:openai-key]');
    expect(record.metadata?.redacted).toBe(true);
  });

  it('should redact email addresses', async () => {
    const record = await store.save({
      agentId: TEST_AGENT_ID,
      content: 'Contact me at user@example.com',
    });

    expect(record.content).not.toContain('user@example.com');
    expect(record.content).toContain('[REDACTED:email]');
  });

  // ── Recency Reinforcement ──────────────────────────────────────────────

  it('should reinforce importance on access', async () => {
    const record = await store.save({
      agentId: TEST_AGENT_ID,
      content: 'Important meeting notes',
      importance: 0.5,
      tags: ['meetings'],
    });

    const initialImportance = record.importance;

    // Access the memory via get
    const accessed = await store.get(TEST_AGENT_ID, record.id);
    expect(accessed).not.toBeNull();
    expect(accessed!.importance).toBeGreaterThan(initialImportance);

    // Access count should increment
    expect(accessed!.metadata?.accessCount).toBe(1);
  });

  // ── Importance Decay ───────────────────────────────────────────────────

  it('should apply importance decay over time', async () => {
    // Save a memory with a past lastAccessedAt
    const record = await store.save({
      agentId: TEST_AGENT_ID,
      content: 'Old memory that should decay',
      importance: 0.8,
    });

    // Manually backdate the lastAccessedAt to simulate aging
    const oldDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 days ago
    record.metadata!.lastAccessedAt = oldDate;
    // Write directly to persistence to simulate time passing
    const dbDir = path.join(dir, 'memory');
    const directPersistence = new SqlitePersistence(path.join(dbDir, 'memories.db'));
    directPersistence.upsert(record);
    directPersistence.close();

    // Trigger decay by saving a new memory
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'New memory triggers decay check',
      importance: 0.5,
    });

    // The old memory should have decayed importance
    const retrieved = await store.get(TEST_AGENT_ID, record.id);
    // After reinforcement on get, it will be slightly higher, but the decay
    // from 30 days should still show: 0.8 * 0.995^30 ≈ 0.689
    // Plus reinforcement (+0.01) ≈ 0.699
    expect(retrieved!.importance).toBeLessThan(0.8);
  });

  // ── TTL / Expiry ───────────────────────────────────────────────────────

  it('should not return expired memories in search', async () => {
    // Save a memory that already expired
    const record = await store.save({
      agentId: TEST_AGENT_ID,
      content: 'This memory has expired',
      tags: ['expired'],
      expiresAt: new Date(Date.now() - 1000).toISOString(), // 1 sec ago
    });

    store.rebuildInvertedIndex(TEST_AGENT_ID);

    const results = await store.search({
      agentId: TEST_AGENT_ID,
      tags: ['expired'],
      mode: 'tag',
      topK: 10,
    });

    // Expired memory should not appear
    expect(results.find((r) => r.id === record.id)).toBeUndefined();
  });

  // ── Forget ─────────────────────────────────────────────────────────────

  it('should delete all memories for an agent on forget', async () => {
    await store.save({ agentId: TEST_AGENT_ID, content: 'Memory 1' });
    await store.save({ agentId: TEST_AGENT_ID, content: 'Memory 2' });
    await store.save({ agentId: TEST_AGENT_ID, content: 'Memory 3' });

    let all = await store.list(TEST_AGENT_ID);
    expect(all.length).toBe(3);

    await store.forget(TEST_AGENT_ID);

    all = await store.list(TEST_AGENT_ID);
    expect(all.length).toBe(0);
  });

  // ── Remove ─────────────────────────────────────────────────────────────

  it('should remove a specific memory', async () => {
    const record = await store.save({
      agentId: TEST_AGENT_ID,
      content: 'To be deleted',
    });

    await store.remove(TEST_AGENT_ID, record.id);
    const retrieved = await store.get(TEST_AGENT_ID, record.id);
    expect(retrieved).toBeNull();
  });

  // ── Visibility Filtering ───────────────────────────────────────────────

  it('should filter by visibility in search', async () => {
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'Private memory',
      tags: ['vis-test'],
      visibility: 'private',
    });
    await store.save({
      agentId: TEST_AGENT_ID,
      content: 'Public memory',
      tags: ['vis-test'],
      visibility: 'public',
    });

    store.rebuildInvertedIndex(TEST_AGENT_ID);

    const publicResults = await store.search({
      agentId: TEST_AGENT_ID,
      tags: ['vis-test'],
      mode: 'tag',
      topK: 10,
      visibility: 'public',
    });

    // Only the public memory should appear
    expect(publicResults.length).toBe(1);
    expect(publicResults[0].content).toContain('Public');
  });
});

// ─── Sanitizer Tests ─────────────────────────────────────────────────────────

describe('memorySanitizer', () => {
  it('should redact OpenAI API keys', () => {
    const result = sanitize('Key is sk-abcdefghijklmnopqrstuvwxyz');
    expect(result.sanitizedContent).not.toContain('sk-abcdefghijklmnopqrstuvwxyz');
    expect(result.sanitizedContent).toContain('[REDACTED:openai-key]');
    expect(result.redactionLog.length).toBeGreaterThan(0);
  });

  it('should redact email addresses', () => {
    const result = sanitize('Email: test@example.com');
    expect(result.sanitizedContent).toContain('[REDACTED:email]');
  });

  it('should redact SSNs', () => {
    const result = sanitize('SSN: 123-45-6789');
    expect(result.sanitizedContent).toContain('[REDACTED:ssn]');
  });

  it('should not modify clean content', () => {
    const result = sanitize('This is clean content with no sensitive data.');
    expect(result.sanitizedContent).toBe('This is clean content with no sensitive data.');
    expect(result.redactionLog.length).toBe(0);
  });

  it('should detect sensitive content', () => {
    expect(containsSensitive('sk-abcdefghijklmnopqrstuvwxyz')).toBe(true);
    expect(containsSensitive('nothing sensitive here')).toBe(false);
  });
});

// ─── InvertedIndex Tests ─────────────────────────────────────────────────────

describe('InvertedIndex', () => {
  let index: InvertedIndex;

  beforeEach(() => {
    index = new InvertedIndex();
  });

  it('should add and search by tags', () => {
    index.add('m1', 'content for m1', ['typescript']);
    index.add('m2', 'content for m2', ['python']);
    index.add('m3', 'content for m3', ['typescript', 'react']);

    const results = index.searchByTags(['typescript']);
    expect(results.size).toBe(2);
    expect(results.has('m1')).toBe(true);
    expect(results.has('m3')).toBe(true);
  });

  it('should search by keyword', () => {
    index.add('m1', 'The quick brown fox', []);
    index.add('m2', 'A lazy dog sleeps', []);
    index.add('m3', 'The fox jumps over', []);

    const results = index.searchByKeyword('fox', 10);
    expect(results.length).toBe(2);
    expect(results[0].id).toBe('m1'); // or m3
  });

  it('should remove entries', () => {
    index.add('m1', 'content', ['tag1']);
    index.remove('m1');

    const tagResults = index.searchByTags(['tag1']);
    expect(tagResults.size).toBe(0);
  });
});

// ─── Cosine Similarity Tests ─────────────────────────────────────────────────

describe('cosineSimilarity', () => {
  it('should return 1 for identical vectors', () => {
    const v = [1, 2, 3, 4];
    expect(cosineSimilarity(v, v)).toBeCloseTo(1, 5);
  });

  it('should return 0 for orthogonal vectors', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 5);
  });

  it('should handle zero vectors', () => {
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
  });
});

// ─── MockEmbeddingClient Tests ───────────────────────────────────────────────

describe('MockEmbeddingClient', () => {
  it('should produce deterministic embeddings', async () => {
    const client = new MockEmbeddingClient();
    const e1 = await client.embed('hello world');
    const e2 = await client.embed('hello world');
    expect(e1).toEqual(e2);
  });

  it('should produce different embeddings for different text', async () => {
    const client = new MockEmbeddingClient();
    const e1 = await client.embed('hello');
    const e2 = await client.embed('goodbye');
    expect(e1).not.toEqual(e2);
  });

  it('should produce normalized vectors', async () => {
    const client = new MockEmbeddingClient();
    const e = await client.embed('test string');
    const magnitude = Math.sqrt(e.reduce((s, v) => s + v * v, 0));
    expect(magnitude).toBeCloseTo(1, 3);
  });

  it('should return correct dimensions', () => {
    const client = new MockEmbeddingClient();
    expect(client.dimensions()).toBe(128);
  });
});
