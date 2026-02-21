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
    };

    saveAgentConfig(id, config);

    // Create default SOUL.md
    const defaultSoul =
      soulContent ||
      `# ${name}

You are ${name}, an AI assistant. Be helpful, concise, and accurate.

When you need to call an executable skill, ALWAYS emit a single, valid JSON object (no surrounding explanation) inside the skill invocation marker exactly in this form:

[SKILL:<skill-name>]{{"action":"<action>","params":{...}}}

Examples:
- Invoke web-search: [SKILL:web-search]{"action":"search","params":{"query":"latest red sox score","limit":5}}
- Invoke fs-skill readFile: [SKILL:fs-skill]{"action":"readFile","params":{"path":"README.md"}}

Rules:
1. When invoking a skill, output ONLY the JSON object inside the marker — do not include any additional text, commentary, or formatting.
2. After the skill executes, you will receive its output as a system/skill message. Use that output to produce a concise, user-facing response that summarizes or reformats the skill's results.
3. If the skill fails, respond with a short error message and do not attempt further skill calls for the same request.

Follow these rules strictly so skills can be invoked and their results incorporated reliably.
`;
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
