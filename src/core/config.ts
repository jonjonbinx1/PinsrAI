/**
 * config.ts — Global and agent-level configuration loading/saving.
 * Uses YAML for human-friendly config files.
 */

import * as fs from 'fs';
import * as yaml from 'js-yaml';
import { globalConfigPath, agentConfigPath, ensureDir } from './pinsrPaths';
import * as path from 'path';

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
};

export function loadGlobalConfig(): GlobalConfig {
  const configPath = globalConfigPath();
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
