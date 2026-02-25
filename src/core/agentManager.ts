/**
 * agentManager.ts — Manages multiple agent instances.
 * Discovers agents from ~/.pinsrAI/agents/, creates/deletes/starts/stops them.
 */

import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { agentsRoot, agentDir, ensureAgentDirs, agentSoulPath, ensureBaseDirs } from './pinsrPaths';
import { AgentConfig, saveAgentConfig, loadAgentConfig } from './config';
import { AgentInstance, AgentStatus } from './agentInstance';
import { getSystemLogger } from './logging';

export interface AgentInfo {
  id: string;
  name: string;
  status: AgentStatus;
  description: string;
}

export class AgentManager {
  private agents = new Map<string, AgentInstance>();
  private logger = getSystemLogger();

  constructor() {
    ensureBaseDirs();
  }

  /**
   * Discover all agents from ~/.pinsrAI/agents/.
   */
  discoverAgents(): AgentInfo[] {
    const root = agentsRoot();
    if (!fs.existsSync(root)) return [];

    const entries = fs.readdirSync(root, { withFileTypes: true });
    const agents: AgentInfo[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      const configPath = path.join(agentDir(id), 'config.yaml');

      if (fs.existsSync(configPath)) {
        const config = loadAgentConfig(id);
        const instance = this.agents.get(id);
        agents.push({
          id,
          name: config.name,
          status: instance?.getStatus() ?? 'stopped',
          description: config.description,
        });
      }
    }

    return agents;
  }

  /**
   * Create a new agent with a generated UUID.
   */
  createAgent(name: string, description: string = '', soulContent: string = ''): string {
    const id = uuidv4();
    ensureAgentDirs(id);

    const config: AgentConfig = {
      name,
      description,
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

    saveAgentConfig(id, config);

    // Create default SOUL.md (construct string without large template literal to
    // avoid accidental parsing of internal backticks or ${} sequences).
    const defaultSoul =
      soulContent ||
      [
        '# ' + name,
        '',
        'You are ' + name + ', an AI assistant. Be helpful, concise, and accurate.',
        '',
        '## Skill Invocation',
        '',
        'The runtime will inject a list of available skills into your context before every message.',
        'Only invoke skills whose names appear in that list — never hallucinate a skill name.',
        '',
        '### Executable skills',
        '',
        'Emit the invocation marker on its own line with a single, valid JSON object immediately after it.',
        '',
        'Use placeholder examples in instructional text to avoid accidental live invocations in the system prompt. For instance:',
        '',
        '[SKILL:<skill-name>]{"action":"<action>","params":{}}',
        '',
        'Placeholder examples (do NOT use real skill names in SOUL.md):',
        '- Search example:  [SKILL:<search-skill>]{"action":"search","params":{"query":"<query>","limit":5}}',
        '- Read a file:     [SKILL:<fs-skill>]{"action":"readFile","params":{"path":"<path>"}}',
        '- List directory:  [SKILL:<fs-skill>]{"action":"listDir","params":{"path":"<path>"}}',
        '',
        '### Prompt-only skills',
        '',
        'For skills that do not require code execution, pass your input as free text. Use placeholders in examples:',
        '',
        '[SKILL:<skill-name>]{your free-text input here}',
        '',
        '## Rules',
        '',
        '1. Use placeholder invocation markers in this documentation (e.g. [SKILL:<skill-name>]{...}). Skill markers in SOUL.md are forwarded verbatim to the LLM as part of the system prompt and are NOT executed — live markers may cause the model to emit unintended tool calls.',
        '2. Emit the invocation marker and its JSON/text payload without any surrounding explanation or markdown when you intend the runtime to execute a skill.',
        '   You may write a brief user-facing sentence before the marker if context helps, but nothing after it — the runtime completes the turn once it detects the marker.',
        '3. After the skill executes, its output will be injected into your context as a skill result message. Use that output to compose your final, user-facing response.',
        '4. If a skill fails or is not found, acknowledge the failure briefly and do not retry the same call unless you have changed the parameters.',
        '5. Never expose raw skill output verbatim unless the user explicitly asked for it — summarise or reformat it into a natural response.',
        '',
      ].join('\n');
    fs.writeFileSync(agentSoulPath(id), defaultSoul, 'utf-8');

    // Create initial state file
    fs.writeFileSync(
      path.join(agentDir(id), 'state.json'),
      JSON.stringify({ createdAt: new Date().toISOString(), messageCount: 0 }, null, 2),
      'utf-8',
    );

    this.logger.info(`Created agent: ${name} (${id})`);
    return id;
  }

  /**
   * Delete an agent and all its data.
   */
  async deleteAgent(agentId: string): Promise<void> {
    // Stop if running
    if (this.agents.has(agentId)) {
      await this.stopAgent(agentId);
    }

    const dir = agentDir(agentId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      this.logger.info(`Deleted agent: ${agentId}`);
    }
  }

  /**
   * Start an agent instance.
   */
  async startAgent(agentId: string): Promise<AgentInstance> {
    if (this.agents.has(agentId)) {
      const existing = this.agents.get(agentId)!;
      if (existing.getStatus() === 'running') {
        this.logger.warn(`Agent ${agentId} is already running`);
        return existing;
      }
    }

    const instance = new AgentInstance(agentId);
    this.agents.set(agentId, instance);
    await instance.start();
    return instance;
  }

  /**
   * Stop a running agent.
   */
  async stopAgent(agentId: string): Promise<void> {
    const instance = this.agents.get(agentId);
    if (instance) {
      await instance.stop();
      this.agents.delete(agentId);
    }
  }

  /**
   * Get a running agent instance.
   */
  getAgent(agentId: string): AgentInstance | undefined {
    return this.agents.get(agentId);
  }

  /**
   * Get all running agent instances.
   */
  getRunningAgents(): AgentInstance[] {
    return Array.from(this.agents.values()).filter((a) => a.getStatus() === 'running');
  }

  /**
   * Stop all agents.
   */
  async stopAll(): Promise<void> {
    const promises = Array.from(this.agents.keys()).map((id) => this.stopAgent(id));
    await Promise.allSettled(promises);
  }
}
