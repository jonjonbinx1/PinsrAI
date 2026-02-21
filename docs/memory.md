# Agent Memory Store

The PinsrAI Agent Memory Store provides persistent, searchable, per-agent memory with embedding-based semantic search, content sanitization, and configurable retention policies.

## Overview

Every agent has its own memory store, enabled by default. Agents can save contextual information that persists across sessions and is automatically recalled during conversations.

### Key Features

- **Persistent storage** — SQLite-backed, survives restarts
- **Semantic search** — Embedding-based similarity via pluggable providers
- **Keyword & tag search** — Fast inverted index + FTS5
- **Hybrid search** — Combines semantic, keyword, tag, importance, and recency signals
- **Content sanitization** — Auto-redacts API keys, emails, SSNs, credit cards
- **Quota & eviction** — Configurable per-agent limits with LRU/importance eviction
- **Recency reinforcement** — Frequently accessed memories stay highly ranked
- **Importance decay** — Stale memories naturally fade
- **Audit logging** — All operations logged (never logs secrets)

---

## Schema

### MemoryRecord

| Field        | Type                       | Description                          |
|-------------|---------------------------|--------------------------------------|
| `id`        | `string` (UUID)           | Unique memory identifier             |
| `agentId`   | `string`                  | Owning agent ID                      |
| `createdAt` | `string` (ISO 8601)       | Creation timestamp                   |
| `content`   | `string`                  | Sanitized memory content             |
| `tags`      | `string[]`                | Short token tags for categorization  |
| `importance`| `number` (0–1)            | Importance score                     |
| `visibility`| `'private' \| 'team' \| 'public'` | Access scope              |
| `expiresAt` | `string?` (ISO 8601)      | Optional TTL expiry timestamp        |
| `embedding` | `number[]?`               | Computed embedding vector            |
| `metadata`  | `object?`                 | `lastAccessedAt`, `redacted`, `accessCount` |

---

## Search Modes

### Tag Search (`mode: 'tag'`)
Returns memories matching any of the specified tags. No query text required.

### Keyword Search (`mode: 'keyword'`)
Uses an inverted index (with FTS5 fallback) to find memories matching query tokens.

### Semantic Search (`mode: 'semantic'`)
Computes an embedding for the query and performs cosine similarity against stored vectors. Requires an embedding provider to be configured.

### Hybrid Search (`mode: 'hybrid'`) — **Default**
Combines all three modes with configurable weights:
- `semantic`: 0.5 (default)
- `importance`: 0.3 (default)  
- `recency`: 0.2 (default)

---

## CLI Usage

### Save a memory
```bash
pinsrai memory save <agentId> --content "User prefers dark mode" --tags "preferences,ui" --importance 0.8 --visibility private
```

### Search memories
```bash
pinsrai memory search <agentId> --query "user preferences" --tags "preferences" --mode hybrid --topK 10
```

### List memories
```bash
pinsrai memory list <agentId> --tag=preferences
```

### Forget all memories
```bash
pinsrai memory forget <agentId>
```

---

## Programmatic API

```typescript
import { getMemoryStore } from './core/memoryApi';

// Get store for an agent
const store = await getMemoryStore(agentId);

// Save
const record = await store.save({
  agentId,
  content: 'User prefers TypeScript',
  tags: ['language', 'preferences'],
  importance: 0.8,
  visibility: 'private',
});

// Search
const results = await store.search({
  agentId,
  query: 'programming language',
  tags: ['preferences'],
  mode: 'hybrid',
  topK: 5,
});

// Get by ID
const mem = await store.get(agentId, recordId);

// Remove one
await store.remove(agentId, recordId);

// Forget all
await store.forget(agentId);
```

---

## Admin Controls

### Quota
Default: **10,000 memories per agent**.

When exceeded, the store evicts memories with:
1. Lowest importance (after decay)
2. Oldest `lastAccessedAt` (LRU)

### TTL
Set `expiresAt` on save. Expired memories are pruned during save/search operations.

### Importance Decay
- Factor: `0.995` per day (configurable)
- Applied on save and search operations
- Counteracted by recency reinforcement on access (+0.01 per access)

### Configuration
Pass a `config` object when creating the store:

```typescript
{
  quota: 10_000,
  defaultImportance: 0.5,
  decayFactor: 0.995,
  reinforcementIncrement: 0.01,
  weights: { semantic: 0.5, importance: 0.3, recency: 0.2 },
}
```

---

## Security Considerations

1. **Content sanitization** — All content is scanned for API keys (OpenAI, Anthropic, Tavily, generic), emails, phone numbers, SSNs, and credit cards. Matches are replaced with `[REDACTED:type]` placeholders.

2. **Audit logging** — Saves, deletes, redactions, and evictions are logged to `~/.pinsrAI/agents/<agent-id>/logs/memory-audit.log`. Logs never contain raw secrets or PII.

3. **Secrets management** — Embedding provider credentials are loaded via `secretsManager` and never logged or written to stdout.

4. **File permissions** — SQLite databases are stored under the user's home directory with standard file permissions.

5. **Visibility enforcement** — Search respects the `visibility` field, filtering results by access scope.

---

## Agent Directory Layout

```
~/.pinsrAI/agents/<agent-id>/
├── config.yaml
├── SOUL.md
├── state.json
├── logs/
│   ├── agent.log
│   └── memory-audit.log
├── memory/
│   ├── memories.db       # SQLite: memory records + FTS
│   └── vectors.db        # SQLite: embedding vectors
├── skills/
└── verification/
```

---

## Example SOUL.md with Memory

```markdown
# Agent Persona

You are a helpful coding assistant that remembers user preferences.

## Memory Guidelines

- When the user states a preference, save it with `shouldSave: true`
- Tag preferences with relevant categories
- Set importance based on how broadly applicable the preference is
- Before answering, check recalled memories for relevant context

## Memory Recall

When recalled memories are injected into context, use them to personalize
your responses. For example, if a memory says the user prefers TypeScript,
default to TypeScript in code examples.
```

---

## Running Tests

```bash
npm test
```

Tests use mock embeddings and temp directories — no API keys required.

## Demo Script

```bash
npm run build
npm run demo:memory
```

The demo saves sample memories, searches by tag and semantically, and prints results with masked metadata.
