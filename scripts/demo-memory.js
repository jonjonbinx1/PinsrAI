#!/usr/bin/env node
/**
 * demo-memory.js — Demo script for the agent memory store.
 *
 * Usage:
 *   node scripts/demo-memory.js --mock
 *
 * The --mock flag uses deterministic mock embeddings (no API keys needed).
 *
 * Steps:
 *   1. Save a memory: "User prefers single-fence markdown prompts"
 *   2. Search by tag: "prompt-formatting"
 *   3. Semantic search: "how user likes prompts"
 *   4. Print results (masks sensitive metadata)
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

// ─── Minimal in-process MemoryStore using compiled dist ──────────────────────

async function main() {
  const useMock = process.argv.includes('--mock');
  console.log(`\n🧠 PinsrAI Memory Store Demo (mock=${useMock})\n`);
  console.log('─'.repeat(60));

  // Use a temp agent dir for the demo
  const demoAgentId = 'demo-memory-agent';
  const demoDir = path.join(os.tmpdir(), 'pinsrai-demo-memory');

  // Ensure the agent dir exists under the expected path structure
  const agentMemDir = path.join(os.homedir(), '.pinsrAI', 'agents', demoAgentId, 'memory');
  const agentLogsDir = path.join(os.homedir(), '.pinsrAI', 'agents', demoAgentId, 'logs');
  fs.mkdirSync(agentMemDir, { recursive: true });
  fs.mkdirSync(agentLogsDir, { recursive: true });

  let store;
  try {
    // Try loading from dist
    const { MemoryStore } = require('../dist/core/memoryStore');
    const { SqlitePersistence } = require('../dist/core/memoryPersistence/sqlitePersistence');
    const { SqliteVectorIndex } = require('../dist/core/vectorIndex/sqliteVectorIndex');
    const { MockEmbeddingClient } = require('../dist/core/embeddingClient');
    const { createEmbeddingClient } = require('../dist/core/embeddingClient');

    const persistence = new SqlitePersistence(path.join(agentMemDir, 'memories.db'));
    const vectorIndex = new SqliteVectorIndex(path.join(agentMemDir, 'vectors.db'));

    let embeddingClient = null;
    if (useMock) {
      embeddingClient = new MockEmbeddingClient();
    } else {
      embeddingClient = await createEmbeddingClient();
    }

    store = new MemoryStore({ persistence, vectorIndex, embeddingClient });

    // Clear previous demo data
    await store.forget(demoAgentId);

    // ── Step 1: Save a memory ──────────────────────────────────────────
    console.log('\n📝 Step 1: Saving memory...');
    const saved = await store.save({
      agentId: demoAgentId,
      content: 'User prefers single-fence markdown prompts for code formatting',
      tags: ['prompt-formatting', 'preferences'],
      importance: 0.85,
      visibility: 'private',
    });
    console.log(`   Saved: [${saved.id.slice(0, 8)}...] "${saved.content}"`);
    console.log(`   Tags: ${saved.tags.join(', ')}`);
    console.log(`   Importance: ${saved.importance}`);

    // Save a second memory for variety
    await store.save({
      agentId: demoAgentId,
      content: 'The project uses TypeScript with strict mode enabled',
      tags: ['tech-stack', 'typescript'],
      importance: 0.7,
      visibility: 'private',
    });
    console.log('   Saved second memory: tech-stack info\n');

    // ── Step 2: Tag search ─────────────────────────────────────────────
    console.log('🔖 Step 2: Searching by tag "prompt-formatting"...');
    store.rebuildInvertedIndex(demoAgentId);
    const tagResults = await store.search({
      agentId: demoAgentId,
      tags: ['prompt-formatting'],
      mode: 'tag',
      topK: 5,
    });
    console.log(`   Found ${tagResults.length} result(s):`);
    for (const r of tagResults) {
      printResult(r);
    }

    // ── Step 3: Semantic search ────────────────────────────────────────
    console.log('\n🔍 Step 3: Semantic search for "how user likes prompts"...');
    const semResults = await store.search({
      agentId: demoAgentId,
      query: 'how user likes prompts',
      mode: 'semantic',
      topK: 5,
    });
    console.log(`   Found ${semResults.length} result(s):`);
    for (const r of semResults) {
      printResult(r);
    }

    // ── Step 4: Hybrid search ──────────────────────────────────────────
    console.log('\n🔄 Step 4: Hybrid search for "TypeScript" with tag "tech-stack"...');
    store.rebuildInvertedIndex(demoAgentId);
    const hybridResults = await store.search({
      agentId: demoAgentId,
      query: 'TypeScript',
      tags: ['tech-stack'],
      mode: 'hybrid',
      topK: 5,
    });
    console.log(`   Found ${hybridResults.length} result(s):`);
    for (const r of hybridResults) {
      printResult(r);
    }

    // Cleanup
    await store.forget(demoAgentId);
    store.close();

    console.log('\n' + '─'.repeat(60));
    console.log('✅ Demo complete!\n');
  } catch (err) {
    console.error('❌ Demo failed:', err.message || err);
    console.error('\nMake sure to build first: npm run build');
    if (store) store.close();
    process.exit(1);
  }
}

function printResult(record) {
  console.log(`   [${record.id.slice(0, 8)}...] ${record.content}`);
  console.log(`      Tags: ${record.tags.join(', ')}  Importance: ${record.importance.toFixed(4)}  Visibility: ${record.visibility}`);
  // Mask sensitive metadata
  if (record.metadata) {
    const safe = { ...record.metadata };
    delete safe.embedding;
    console.log(`      Metadata: ${JSON.stringify(safe)}`);
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
