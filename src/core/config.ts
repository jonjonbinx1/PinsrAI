/**
 * config.ts — Global and agent-level configuration loading/saving.
 * Uses YAML for human-friendly config files.
 */

import * as fs from 'fs';
import * as yaml from 'js-yaml';
import { globalConfigPath, agentConfigPath, ensureDir } from './pinsrPaths';
import * as path from 'path';
import { getSystemLogger } from './logging';

// ─── Global Config ───────────────────────────────────────────────────────────

export interface FallbackEntry {
  provider: string;
  model: string;
}

export interface GlobalConfig {
  defaultProvider: string;
  defaultModel: string;
  fallbackChain: FallbackEntry[];
  verification: {
    enabled: boolean;
    autoUpdate: boolean;
    updateIntervalMinutes: number;
    remoteRepo: string;
  };
  logging: {
    level: 'debug' | 'info' | 'warn' | 'error';
    consoleEnabled: boolean;
    fileEnabled: boolean;
  };
  apiKeys: Record<string, string>;
  /** Tool call configuration: per-agent default and optional overrides */
  maxToolCalls?: {
    perAgentDefault: number;
    overrides?: Record<string, number>;
  };
}

const DEFAULT_GLOBAL_CONFIG: GlobalConfig = {
  defaultProvider: 'openai',
  defaultModel: 'gpt-4.1-mini',
  fallbackChain: [
    { provider: 'openai', model: 'gpt-4.1-mini' },
    { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
  ],
  verification: {
    enabled: true,
    autoUpdate: true,
    updateIntervalMinutes: 60,
    remoteRepo: 'https://github.com/jonjonbinx1/PinsrSkills.git',
  },
  logging: {
    level: 'info',
    consoleEnabled: true,
    fileEnabled: true,
  },
  apiKeys: {},
  maxToolCalls: {
    perAgentDefault: 50,
    overrides: {},
  },
};

export function loadGlobalConfig(): GlobalConfig {
  const configPath = globalConfigPath();
  // log for troubleshooting
  getSystemLogger().debug(`Loading global config from ${configPath}`);
  if (!fs.existsSync(configPath)) {
    saveGlobalConfig(DEFAULT_GLOBAL_CONFIG);
    return { ...DEFAULT_GLOBAL_CONFIG };
  }
  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    const parsed = yaml.load(raw) as Partial<GlobalConfig>;
    return { ...DEFAULT_GLOBAL_CONFIG, ...parsed };
  } catch {
    return { ...DEFAULT_GLOBAL_CONFIG };
  }
}

export function saveGlobalConfig(config: GlobalConfig): void {
  const configPath = globalConfigPath();
  getSystemLogger().debug(`Saving global config to ${configPath}`);
  ensureDir(path.dirname(configPath));
  fs.writeFileSync(configPath, yaml.dump(config, { lineWidth: 120 }), 'utf-8');
}


// ─── Agent Config ────────────────────────────────────────────────────────────

export interface DiscordConfig {
  enabled: boolean;
  botToken: string;
  mode: 'dm-only' | 'server-only' | 'both';
  allowedServers: string[];
  allowedChannels: string[];
  useSlashCommands: boolean;
}

/**
 * A reasoning limit is either:
 *   0            → feature disabled for this counter
 *   positive int → fixed maximum
 *   'unbounded'  → loop until success or hard failure
 */
export type ReasoningLimit = number | 'unbounded';

/**
 * Context management policy for the agent's reasoning loop.
 *
 * Controls:
 *  - How many recent non-system turns are passed to the executor.
 *  - How long tool outputs are before truncation.
 *  - Whether tool outputs are automatically persisted to memory.
 *  - How many memories are recalled for planner calls.
 *  - How many recent step outputs are injected into planner context
 *    for long-running multi-step plans.
 */
export interface ContextConfig {
  /** Max non-system messages passed to each executor step call. Default: 6 */
  executorWindowSize: number;
  /** Max characters for a single normalised tool output. Default: 800 */
  maxToolOutputChars: number;
  /** Auto-save normalised tool outputs to memory for long-plan recall. Default: true */
  autoPersistToolOutputs: boolean;
  /** Number of memories to recall per planner call. Default: 5 */
  memoryRecallTopK: number;
  /** Max recent step outputs injected into planner as memories. Default: 3 */
  plannerRecentStepOutputs: number;
  /**
   * Estimated token budget for the executor context window.
   * When the windowed message array exceeds this limit the window is further
   * trimmed oldest-first until it fits.  Default: 16000.
   */
  contextTokenBudget: number;
  /**
   * Estimated token count of non-system conversationHistory entries that
   * triggers automatic LLM-based summarization of the oldest turns.
   * Set to 0 to disable summarization.  Default: 3000.
   */
  conversationSummarizationThreshold: number;
  /**
   * After summarization, the rolling summary message is targeted at this
   * many estimated tokens so the compressed summary doesn't itself grow
   * unbounded.  Default: 600.
   */
  summarizationTargetTokens: number;
  /**
   * Perform a fresh memory search keyed on each individual plan step
   * description before executing that step.  Default: true.
   */
  perStepMemoryRecall: boolean;
  /** Number of memories recalled per plan step (perStepMemoryRecall). Default: 3 */
  perStepMemoryTopK: number;
}

export interface ReasoningConfig {
  /** Master switch – when false no reflection or verification loops run. */
  enabled: boolean;
  /** How many pre-execution reflection passes the agent may perform. */
  maxReflectionPasses: ReasoningLimit;
  /** How many times the agent may retry a failed plan step. */
  maxVerificationRetries: ReasoningLimit;
}

export interface AgentConfig {
  name: string;
  description: string;
  soulPath: string;
  enabledSkills: string[];
  disabledSkills: string[];
  llm: {
    provider?: string;
    model?: string;
  };
  discord: DiscordConfig;
  reasoning: ReasoningConfig;
  /** Context management policy for the reasoning loop. */
  context: ContextConfig;
  /** Optional per-agent maximum tool-calls for this agent. When omitted the global per-agent default is used. */
  maxToolCalls?: number;
}

const DEFAULT_AGENT_CONFIG: AgentConfig = {
  name: 'Unnamed Agent',
  description: '',
  soulPath: 'SOUL.md',
  enabledSkills: ['*'],
  disabledSkills: [],
  llm: {},
  discord: {
    enabled: false,
    botToken: '',
    mode: 'both',
    allowedServers: [],
    allowedChannels: [],
    useSlashCommands: false,
  },
  reasoning: {
    enabled: true,
    maxReflectionPasses: 1,
    maxVerificationRetries: 1,
  },
  context: {
    executorWindowSize: 6,
    maxToolOutputChars: 800,
    autoPersistToolOutputs: true,
    memoryRecallTopK: 5,
    plannerRecentStepOutputs: 3,
    contextTokenBudget: 16_000,
    conversationSummarizationThreshold: 3_000,
    summarizationTargetTokens: 600,
    perStepMemoryRecall: true,
    perStepMemoryTopK: 3,
  },
};

export function loadAgentConfig(agentId: string): AgentConfig {
  const configPath = agentConfigPath(agentId);
  if (!fs.existsSync(configPath)) {
    saveAgentConfig(agentId, DEFAULT_AGENT_CONFIG);
    return { ...DEFAULT_AGENT_CONFIG };
  }
  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    const parsed = yaml.load(raw) as Partial<AgentConfig>;
    return deepMerge(DEFAULT_AGENT_CONFIG, parsed) as AgentConfig;
  } catch {
    return { ...DEFAULT_AGENT_CONFIG };
  }
}

export function saveAgentConfig(agentId: string, config: AgentConfig): void {
  const configPath = agentConfigPath(agentId);
  ensureDir(path.dirname(configPath));
  fs.writeFileSync(configPath, yaml.dump(config, { lineWidth: 120 }), 'utf-8');
}

// ─── Utilities ───────────────────────────────────────────────────────────────

function deepMerge(target: Record<string, any>, source: Record<string, any>): Record<string, any> {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    if (
      source[key] &&
      typeof source[key] === 'object' &&
      !Array.isArray(source[key]) &&
      target[key] &&
      typeof target[key] === 'object' &&
      !Array.isArray(target[key])
    ) {
      result[key] = deepMerge(target[key], source[key]);
    } else if (source[key] !== undefined) {
      result[key] = source[key];
    }
  }
  return result;
}
