# PinsrAI — Agentic Harness

A multi-agent orchestration harness with configurable LLM routing, a markdown-based skill system, Git-based skill verification, Discord integration, and an Electron UI.

## Features

- **Multi-agent**: Run multiple agents on the same machine, each with its own config, SOUL, state, and logs
- **SOUL.md**: Each agent's personality and system prompt lives in a dedicated `SOUL.md` with hot-reload
- **Skill System**: Markdown-based skills with YAML frontmatter, optional code execution via subprocesses
- **Git Verification**: Skills are verified against a remote repo; unverified skills trigger user prompts
- **LLM Routing**: Multi-provider support (OpenAI, Anthropic, custom), per-skill/per-agent model overrides, fallback chains
- **Discord Integration**: DMs, servers, slash commands, multiple bots per machine
- **Electron UI**: Agent list, chat view, settings panel, skill management
- **CLI**: Full command-line interface for headless operation
- **Fault Tolerant**: Subprocess failures, LLM errors, and Discord disconnects are handled gracefully

---

## Quick Start

### Prerequisites

- Node.js 18+
- npm, yarn, or pnpm

### Install

```bash
cd pinsr-ai-harness
npm install
```

### Build

```bash
npm run build          # Compile TypeScript
npm run build:renderer # Bundle React UI
npm run build:all      # Both
```

### Run (CLI)

```bash
# Initialize ~/.pinsrAI directories and default config
npm run start:cli -- init

# Create an agent
npm run start:cli -- create-agent "My Agent" "A helpful assistant"

# List agents
npm run start:cli -- agents

# Interactive chat (replace <agent-id> with the UUID from create output)
npm run start:cli -- chat <agent-id>

# List skills
npm run start:cli -- skills

# Verify skills against remote
npm run start:cli -- verify-skills
```

### Run (Electron UI)

```bash
npm run start
```

---

## Architecture

```
pinsr-ai-harness/          ← Project repo (harness code only)
├── src/
│   ├── core/              ← Agent manager, LLM router, config, logging
│   ├── skills/            ← Skill loader, verifier, hashing
│   ├── providers/         ← LLM provider registry + built-in providers
│   ├── discord/           ← Discord client manager + agent binding
│   ├── persistence/       ← File-based state stores
│   ├── ui/                ← Electron main/preload + React renderer
│   └── cli/               ← CLI entry point and commands
├── skills/                ← Skill definitions (project-local)
│   ├── example-skill/
│   └── web-search/
└── package.json

~/.pinsrAI/                ← User data (outside repo)
├── global-config.yaml
├── agents/
│   └── <agent-uuid>/
│       ├── SOUL.md
│       ├── config.yaml
│       ├── state.json
│       ├── verification/
│       └── logs/
├── providers/             ← Custom LLM provider scripts
└── cache/
    └── skills-remote/     ← Cloned remote skills repo
```

---

## Configuration

### Global Config (`~/.pinsrAI/global-config.yaml`)

Created automatically on first run. Example:

```yaml
defaultProvider: openai
defaultModel: gpt-4.1-mini
fallbackChain:
  - provider: openai
    model: gpt-4.1-mini
  - provider: anthropic
    model: claude-sonnet-4-20250514
verification:
  enabled: true
  autoUpdate: true
  updateIntervalMinutes: 60
  remoteRepo: https://github.com/jonjonbinx1/PinsrSkills.git
logging:
  level: info
  consoleEnabled: true
  fileEnabled: true
apiKeys:
  openai: sk-...
  anthropic: sk-ant-...
```

### Agent Config (`~/.pinsrAI/agents/<id>/config.yaml`)

```yaml
name: My Agent
description: A helpful assistant
soulPath: SOUL.md
enabledSkills:
  - "*"     # All skills enabled by default
disabledSkills: []
llm:
  provider: ""   # Empty = use global default
  model: ""
discord:
  enabled: false
  botToken: ""
  mode: both       # dm-only | server-only | both
  allowedServers: []
  allowedChannels: []
  useSlashCommands: false
```

### SOUL.md (`~/.pinsrAI/agents/<id>/SOUL.md`)

The agent's system prompt. Markdown format. Hot-reloaded on save.

```markdown
# My Agent

You are a helpful AI assistant named My Agent.
You are concise, accurate, and friendly.
Always think step by step before answering.
```

---

## Skill System

### Creating a Skill

1. Create a folder under `/skills/`:
   ```
   skills/my-skill/
   ├── skill.md       ← Required
   └── run.js         ← Optional (for executable skills)
   ```

2. Write `skill.md` with YAML frontmatter:

   ```markdown
   ---
   name: "my-skill"
   version: "1.0.0"
   description: "Does something useful"
   requires_code: true
   entrypoint: "run.js"
   language: "node"
   permissions:
     - "network"
   llm_model: "gpt-4.1-mini"    # Optional: override the model for this skill
   tags:
     - "utility"
   ---

   # My Skill Prompt

   Instructions for the LLM when using this skill...
   ```

3. For executable skills, the entrypoint receives JSON via stdin:
   ```json
   { "message": "user input", "context": { "agentId": "..." } }
   ```
   And should write JSON to stdout.

### Skill Types

- **Prompt-only** (`requires_code: false`): The skill's markdown prompt is injected into the LLM context
- **Executable** (`requires_code: true`): The entrypoint runs as a subprocess and its output feeds back to the agent

### Skill Invocation

During conversation, if the LLM outputs `[SKILL:skillName]{input}`, the harness will:
1. Look up the skill in the registry
2. Execute it (subprocess or prompt injection)
3. Feed the result back to the LLM for final response

---

## Skill Verification

Skills are verified by comparing SHA-256 hashes of local files against a remote Git repository.

- **Remote repo**: `https://github.com/jonjonbinx1/PinsrSkills.git` (configurable)
- **Marketplace UI**: browse and install skills directly from the remote PinsrSkills repository within the application. Supports search, explorer view, and detailed metadata display.
- **Verification results** are stored per-agent under `~/.pinsrAI/agents/<id>/verification/`

### Verification States

| State | Meaning |
|-------|---------|
| `verified` | Local and remote hashes match |
| `unverified` | Hashes differ or skill not in remote |
| `trusted` | User manually trusted the skill |
| `quarantined` | User quarantined the skill (disabled) |

### User Decisions for Unverified Skills

- **Allow once**: Run this time, ask again next time
- **Always allow**: Mark as trusted permanently
- **Quarantine**: Disable the skill until manually re-enabled

### Commands

```bash
pinsrai sync-skills      # Clone/update remote skills repo
pinsrai verify-skills    # Compare local vs remote hashes
pinsrai update-skills    # Pull updates from remote
```

---

## LLM Providers

### Built-in Providers

- **OpenAI** — `gpt-*`, `o1*`, `o3*`, `o4*` models
- **Anthropic** — `claude-*` models

### Model Resolution Order

```
Skill llm_model → Agent llm.model → Global defaultModel
```

If the primary provider/model fails, the fallback chain is used.

### Custom Providers

Drop a `.js` file in `~/.pinsrAI/providers/`:

```javascript
// ~/.pinsrAI/providers/myProvider.js
module.exports = {
  name: 'my-provider',
  
  supportsModel(model) {
    return model.startsWith('my-');
  },
  
  async call({ model, messages, temperature, maxTokens }) {
    // Call your custom API here
    const response = await fetch('https://my-api.com/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens }),
    });
    const data = await response.json();
    return {
      content: data.text,
      usage: { promptTokens: data.usage?.input, completionTokens: data.usage?.output },
    };
  }
};
```

Custom providers are loaded automatically on startup.

---

## Discord Integration

### Setup

1. Create a Discord bot at https://discord.com/developers/applications
2. Enable the **Message Content Intent** in the bot settings
3. Copy the bot token
4. Set in agent config:

```yaml
discord:
  enabled: true
  botToken: "YOUR_BOT_TOKEN"
  mode: both          # dm-only | server-only | both
  allowedServers:     # Empty = all servers
    - "123456789"
  allowedChannels:    # Empty = all channels
    - "987654321"
  useSlashCommands: false
```

### Behavior

- In **DM mode**: The agent responds to all direct messages
- In **server mode**: The agent responds when @mentioned
- Multiple agents can share the same bot token or use different ones
- Auto-reconnects on disconnect

---

## Electron UI

The UI provides:

- **Agent List** (sidebar): Create, delete, and select agents
- **Chat View**: Start/stop agents, send messages, view responses
- **Settings Panel**: Configure global and per-agent settings (API keys, models, Discord, etc.)
- **Skill Management**: View skills, verification status, sync/verify/update, manage quarantine

### IPC Bridge

The renderer communicates with the backend via a secure IPC bridge (`contextBridge`). All operations are available under `window.pinsrAI.*`.

## Marketplace

A new **Marketplace** tab exposes a searchable catalog of skills pulled from the remote
PinsrSkills Git repository. Skills are organized by contributor (`<contributor>/<skill>`)
and parsed on‑the‑fly to extract whatever YAML frontmatter is present. You can:

1. Search across any metadata field with partial/fuzzy matching.
2. Browse contributors in an explorer tree and select individual skills.
3. View full metadata and description for a skill.
4. Install the skill into your project; the directory structure in `./skills` will
   mirror the remote repo (contributor folders are preserved).

The marketplace is designed to gracefully handle missing or evolving frontmatter
fields, and new metadata will automatically surface in the UI without breaking anything.


---

## Logging

- Per-agent logs: `~/.pinsrAI/agents/<id>/logs/`
- Log levels: `debug`, `info`, `warn`, `error`
- Rotating log files (14 day retention)
- Separate error log

---

## Fault Tolerance

- **Skill subprocess failures**: Caught and surfaced to logs/UI; harness continues
- **LLM provider failures**: Automatic fallback chain traversal
- **Discord disconnects**: Auto-reconnect via discord.js
- **Uncaught exceptions**: Logged without crashing the harness

---

## Development

```bash
npm run dev            # Watch mode TypeScript compilation
npm run lint           # Run ESLint
npm run lint:fix       # Auto-fix lint issues
npm run format         # Run Prettier
npm run clean          # Remove dist/
```

## License

MIT

---

## OpenClaw Skills

The harness ships with five core executable skills following the PinsrAI subprocess protocol. Each skill accepts JSON on stdin and emits JSON on stdout.

### Subprocess Protocol

**Input** (stdin):
```json
{
  "action": "string",
  "params": {},
  "context": { "agentId": "...", "cwd": "..." }
}
```

**Output** (stdout):
```json
{
  "success": true,
  "output": {},
  "error": null,
  "metadata": { "durationMs": 123 }
}
```

### Installed Skills

| Skill | Actions | Description |
|-------|---------|-------------|
| `fs-skill` | readFile, writeFile, appendFile, deleteFile, listDirectory, stat | Filesystem operations (sandboxed) |
| `shell-skill` | exec | Shell command execution (blocklisted, timeout-enforced) |
| `web-search` | search | Web search via Tavily (primary), DuckDuckGo, Wikipedia |
| `code-runner` | run | Sandboxed JS/TS code execution via Node.js `vm` |
| `editor-skill` | applyPatch | Apply unified diffs or JSON patches to files |

### Skill Invocation (LLM Pattern)

Executable skills use the v2 protocol pattern:
```
[SKILL:fs-skill]{"action":"readFile","params":{"path":"README.md"}}
[SKILL:shell-skill]{"action":"exec","params":{"cmd":"npm test"}}
[SKILL:web-search]{"action":"search","params":{"query":"Node.js 22 features","limit":5}}
[SKILL:code-runner]{"action":"run","params":{"code":"2+2"}}
[SKILL:editor-skill]{"action":"applyPatch","params":{"patch":"...","format":"git-diff","confirm":false}}
```

### Testing Skills

```bash
# Run all skill demos
npm run test:skills

# Or invoke individually
node scripts/test-skill-invoke.js --skill fs-skill --action readFile --params '{"path":"README.md"}'
node scripts/test-skill-invoke.js --skill shell-skill --action exec --params '{"cmd":"echo hello"}'
node scripts/test-skill-invoke.js --skill code-runner --action run --params '{"code":"[1,2,3].map(x=>x*2)"}'
```

---

## Secrets Manager

API keys and credentials are stored securely under `~/.pinsrAI/secrets/` with user-only file permissions.

### CLI Usage

```bash
# Set a secret
pinsrai secrets set tavily '{"apiKey":"tvly-..."}'

# Or create directly
echo '{"apiKey":"tvly-..."}' > ~/.pinsrAI/secrets/tavily.json

# List secrets
pinsrai secrets list

# Remove a secret
pinsrai secrets remove tavily
```

### Programmatic Usage (TypeScript)

```typescript
import { getSecretsManager } from './src/core/secretsManager';

const secrets = getSecretsManager();
await secrets.set('tavily', { apiKey: 'tvly-...' });
const creds = await secrets.get('tavily');  // { apiKey: 'tvly-...' }
const providers = await secrets.list();      // ['tavily']
await secrets.remove('tavily');
```

### Supported Secrets

| Provider | File | Used By |
|----------|------|---------|
| `tavily` | `~/.pinsrAI/secrets/tavily.json` | web-search skill |

---

## Example Agent Layout

Agents live under `~/.pinsrAI/agents/<agent-id>/`:

```
~/.pinsrAI/agents/example-agent/
├── SOUL.md              # Agent personality/system prompt
├── config.yaml          # Agent configuration
├── state.json           # Persisted state
├── verification/        # Per-skill verification records
│   ├── fs-skill.json
│   └── web-search.json
└── logs/
    ├── agent.log
    ├── error.log
    └── skills/          # Per-skill audit logs
        ├── fs-skill.log
        ├── shell-skill.log
        └── web-search.log
```

### Example SOUL.md

```markdown
# Example Agent

You are a helpful coding assistant. You can:
- Read and write files using [SKILL:fs-skill]
- Run shell commands using [SKILL:shell-skill]
- Search the web using [SKILL:web-search]
- Execute code snippets using [SKILL:code-runner]
- Apply patches using [SKILL:editor-skill]

When a user asks you to perform a task, use the appropriate skill by outputting:
[SKILL:skill-name]{"action":"actionName","params":{...}}

Always prefer reading files before modifying them. Use dry-run mode for patches before applying.
```

### Example config.yaml

```yaml
name: Example Agent
description: A coding assistant with full skill access
soulPath: SOUL.md
enabledSkills:
  - "*"
disabledSkills: []
llm:
  provider: openai
  model: gpt-4.1-mini
discord:
  enabled: false
```
