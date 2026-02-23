/**
 * memoryApi.ts — Thin API layer for agent memory.
 * Provides factory functions to create per-agent MemoryStore instances,
 * and convenience functions for use by agentInstance and CLI.
 */

import { MemoryStore } from './memoryStore';
import { SqlitePersistence } from './memoryPersistence/sqlitePersistence';
import { SqliteVectorIndex } from './vectorIndex/sqliteVectorIndex';
import { InMemoryPersistence } from './memoryPersistence/inMemoryPersistence';
import { InMemoryVectorIndex } from './vectorIndex/inMemoryVectorIndex';
import { getAgentLogger } from './logging';
import { createEmbeddingClient } from './embeddingClient';
import {
  MemoryRecord,
  MemorySaveRequest,
  MemorySearchRequest,
  MemoryStoreConfig,
  EmbeddingClient,
} from './memoryTypes';

// ─── Per-Agent Store Cache ───────────────────────────────────────────────────

const storeCache = new Map<string, MemoryStore>();

/**
 * Get or create a MemoryStore for a specific agent.
 * Caches instances per agentId.
 */
export async function getMemoryStore(
  agentId: string,
  options?: {
    embeddingClient?: EmbeddingClient | null;
    mock?: boolean;
    config?: Partial<MemoryStoreConfig>;
  },
): Promise<MemoryStore> {
  if (storeCache.has(agentId)) {
    return storeCache.get(agentId)!;
  }

  let persistence;
  let vectorIndex;

  try {
    persistence = SqlitePersistence.forAgent(agentId);
    vectorIndex = SqliteVectorIndex.forAgent(agentId);
  } catch (err: any) {
    const logger = getAgentLogger(agentId);
    logger.warn(
      'Memory store initialization failed (falling back to in-memory): ' +
        (err?.message ?? String(err)),
    );
    logger.warn(
      'If you see a native module ABI error for better-sqlite3, try `npm rebuild` or reinstalling dependencies.',
    );

    persistence = InMemoryPersistence.forAgent(agentId);
    vectorIndex = InMemoryVectorIndex.forAgent(agentId);
  }

  let embeddingClient: EmbeddingClient | null = null;
  if (options?.embeddingClient !== undefined) {
    embeddingClient = options.embeddingClient;
  } else {
    embeddingClient = await createEmbeddingClient({ mock: options?.mock });
  }

  const store = new MemoryStore({
    persistence: persistence as unknown as SqlitePersistence,
    vectorIndex: vectorIndex as unknown as SqliteVectorIndex,
    embeddingClient,
    config: options?.config,
  });

  // Rebuild inverted index from existing data
  store.rebuildInvertedIndex(agentId);

  storeCache.set(agentId, store);
  return store;
}

/**
 * Close and remove a cached MemoryStore for an agent.
 */
export function closeMemoryStore(agentId: string): void {
  const store = storeCache.get(agentId);
  if (store) {
    store.close();
    storeCache.delete(agentId);
  }
}

/**
 * Close all cached MemoryStores.
 */
export function closeAllMemoryStores(): void {
  for (const [id, store] of storeCache) {
    store.close();
  }
  storeCache.clear();
}

// ─── Convenience wrapper functions ───────────────────────────────────────────

/**
 * Save a memory for an agent.
 */
export async function saveMemory(req: MemorySaveRequest): Promise<MemoryRecord> {
  const store = await getMemoryStore(req.agentId);
  return store.save(req);
}

/**
 * Search memories for an agent.
 */
export async function searchMemories(req: MemorySearchRequest): Promise<MemoryRecord[]> {
  const store = await getMemoryStore(req.agentId);
  return store.search(req);
}

/**
 * Get a specific memory by ID.
 */
export async function getMemory(agentId: string, id: string): Promise<MemoryRecord | null> {
  const store = await getMemoryStore(agentId);
  return store.get(agentId, id);
}

/**
 * List memories for an agent, optionally filtered by tags.
 */
export async function listMemories(agentId: string, tags?: string[]): Promise<MemoryRecord[]> {
  const store = await getMemoryStore(agentId);
  return store.list(agentId, tags);
}

/**
 * Remove a specific memory.
 */
export async function removeMemory(agentId: string, id: string): Promise<void> {
  const store = await getMemoryStore(agentId);
  return store.remove(agentId, id);
}

/**
 * Forget all memories for an agent.
 */
export async function forgetMemories(agentId: string): Promise<void> {
  const store = await getMemoryStore(agentId);
  return store.forget(agentId);
}
