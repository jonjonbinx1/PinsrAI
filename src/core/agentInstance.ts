/**
 * agentInstance.ts — Represents a running agent instance.
 * Manages the agent's lifecycle: SOUL loading, skill resolution, LLM routing, conversation.
 */

import { v4 as uuidv4 } from 'uuid';
import { SoulLoader, SoulContent } from './soulLoader';
import { AgentConfig, ReasoningLimit, loadAgentConfig } from './config';
import { getAgentLogger } from './logging';
import { ensureAgentDirs, agentDir } from './pinsrPaths';
import { routeLLMCall, RoutingContext } from './llmRouter';
import { getSkillRegistry } from './skillRegistry';
import { executeSkill, getSkillPrompt } from './skillExecutor';
import { SkillDefinition } from '../skills/skillTypes';
import * as winston from 'winston';
import { getMemoryStore, closeMemoryStore } from './memoryApi';
import { MemoryStore } from './memoryStore';
import { MemorySaveRequest, MemoryRecord } from './memoryTypes';
import { Planner, Plan, LLMCallFn, PlannerContext } from './planner';
import { Executor, StepResult, ExecutionContext } from './executor';
import * as os from 'os';

// ─── Reasoning helpers ────────────────────────────────────────────────────────

/** Returns true when a counter has reached its configured limit. */
function limitReached(count: number, limit: ReasoningLimit): boolean {
  if (limit === 'unbounded') return false;
  return count >= limit;
}

export type AgentStatus = 'stopped' | 'starting' | 'running' | 'error';

export interface ConversationMessage {
  id: string;
  role: 'system' | 'user' | 'assistant' | 'skill';
  content: string;
  timestamp: Date;
  metadata?: Record<string, any>;
}

export class AgentInstance {
  readonly id: string;
  private config: AgentConfig;
  private soulLoader: SoulLoader;
  private logger: winston.Logger;
  private status: AgentStatus = 'stopped';
  private conversationHistory: ConversationMessage[] = [];
  private eventHandlers = new Map<string, Array<(...args: any[]) => void>>();
  private memoryStore: MemoryStore | null = null;
  private memoryEnabled: boolean = true;

  constructor(agentId: string) {
    this.id = agentId;
    ensureAgentDirs(agentId);
    this.config = loadAgentConfig(agentId);
    this.soulLoader = new SoulLoader(agentId);
    this.logger = getAgentLogger(agentId);
  }

  /** Start the agent instance. */
  async start(): Promise<void> {
    this.status = 'starting';
    this.logger.info(`Starting agent: ${this.config.name} (${this.id})`);

    try {
      // Load SOUL
      this.soulLoader.load();
      this.soulLoader.startWatching();
      this.soulLoader.onReload((content) => {
        this.logger.info('SOUL reloaded, updating system prompt');
        this.emit('soul-reloaded', content);
      });

      // Initialize conversation with system prompt
      this.conversationHistory = [];
      const soulContent = this.soulLoader.getContent();
      if (soulContent.raw) {
        this.conversationHistory.push({
          id: uuidv4(),
          role: 'system',
          content: soulContent.raw,
          timestamp: new Date(),
        });
      }

      // Initialize memory store (enabled by default; agents may opt out via config)
      if (this.memoryEnabled) {
        try {
          this.memoryStore = await getMemoryStore(this.id);
          this.logger.info('Memory store initialized');
        } catch (err) {
          this.logger.warn(`Memory store initialization failed (non-fatal): ${err}`);
          this.memoryStore = null;
        }
      }

      this.status = 'running';
      this.logger.info(`Agent started: ${this.config.name}`);
      this.emit('started');
    } catch (err) {
      this.status = 'error';
      this.logger.error(`Failed to start agent: ${err}`);
      this.emit('error', err);
      throw err;
    }
  }

  /** Stop the agent. */
  async stop(): Promise<void> {
    this.logger.info(`Stopping agent: ${this.config.name}`);
    this.soulLoader.dispose();
    closeMemoryStore(this.id);
    this.memoryStore = null;
    this.status = 'stopped';
    this.emit('stopped');
  }

  /** Get agent status. */
  getStatus(): AgentStatus {
    return this.status;
  }

  /** Get agent config. */
  getConfig(): AgentConfig {
    return this.config;
  }

  /** Reload config from disk. */
  reloadConfig(): void {
    this.config = loadAgentConfig(this.id);
    this.emit('config-reloaded', this.config);
  }

  /** Get conversation history. */
  getHistory(): ConversationMessage[] {
    return [...this.conversationHistory];
  }

  /**
   * Process a user message: add to history, invoke LLM, return response.
   * If the LLM response contains a skill invocation marker, execute the skill.
   * When reasoning is enabled the message is processed via the multi-stage
   * plan → reflect → execute → verify → final-reflect pipeline.
   */
  async processMessage(userMessage: string, signal?: AbortSignal): Promise<string> {
    if (this.status !== 'running') {
      throw new Error(`Agent ${this.id} is not running (status: ${this.status})`);
    }

    // Add user message
    this.conversationHistory.push({
      id: uuidv4(),
      role: 'user',
      content: userMessage,
      timestamp: new Date(),
    });

    const throwIfAborted = () => {
      if (signal?.aborted) throw new Error('Request aborted');
    };

    throwIfAborted();

    const routingCtx: RoutingContext = { agentConfig: this.config };

    // Build messages for LLM
    const messages = this.conversationHistory.map((m) => ({
      role: m.role === 'skill' ? ('assistant' as const) : (m.role as 'system' | 'user' | 'assistant'),
      content: m.content,
    }));

    // ── Pre-action recall: inject relevant memories into context ──
    let recalledMemoryStrings: string[] = [];
    if (this.memoryStore) {
      try {
        const memories = await this.memoryStore.search({
          agentId: this.id,
          query: userMessage,
          mode: 'hybrid',
          topK: 5,
        });
        if (memories.length > 0) {
          recalledMemoryStrings = memories.map(
            (m) => `[Memory] ${m.content} (tags: ${m.tags.join(', ')})`,
          );
          messages.push({
            role: 'system',
            content: `Relevant memories:\n${recalledMemoryStrings.join('\n')}`,
          });
        }
      } catch (err) {
        this.logger.warn(`Memory recall failed (non-fatal): ${err}`);
      }
    }

    throwIfAborted();

    // Append available skills info to system context
    const skillInfo = this.buildSkillInfo();
    if (skillInfo) {
      messages.push({ role: 'system', content: skillInfo });
    }

    // ── Reasoning loop ────────────────────────────────────────────────────────
    const reasoningCfg = this.config.reasoning;
    if (reasoningCfg?.enabled) {
      try {
        const response = await this.runReasoningLoop(
          userMessage,
          messages,
          routingCtx,
          recalledMemoryStrings,
          signal,
        );

        this.conversationHistory.push({
          id: uuidv4(),
          role: 'assistant',
          content: response,
          timestamp: new Date(),
          metadata: { reasoning: true },
        });

        this.emit('message', { role: 'assistant', content: response });
        return response;
      } catch (err) {
        this.logger.error(`Reasoning loop failed, falling back to direct LLM call: ${err}`);
        // Fall through to the standard single-call path below.
      }
    }

    // ── Standard (non-reasoning) path ─────────────────────────────────────────
    try {
      this.logger.debug(`Routing initial LLM call: messages=${messages.length} routingCtx=${JSON.stringify(routingCtx)}`);
      const result = await routeLLMCall({ messages }, routingCtx);
      let responseContent = result.content;

      // Check for skill invocation pattern: [SKILL:skillName]{input}
      // Use a brace-aware extractor to correctly capture nested JSON and respect string escapes.
      const extract = (text: string) => {
        const marker = '[SKILL:';
        const start = text.indexOf(marker);
        if (start === -1) return null;
        const nameStart = start + marker.length;
        const nameEnd = text.indexOf(']', nameStart);
        if (nameEnd === -1) return null;
        const skillName = text.slice(nameStart, nameEnd).trim();
        const braceStart = text.indexOf('{', nameEnd + 1);
        if (braceStart === -1) return null;

        let i = braceStart;
        let depth = 0;
        const len = text.length;
        while (i < len) {
          const ch = text[i];
          if (ch === '"') {
            // skip string literal, handle escapes
            i++;
            while (i < len) {
              if (text[i] === '\\') {
                i += 2;
                continue;
              }
              if (text[i] === '"') {
                i++;
                break;
              }
              i++;
            }
            continue;
          }
          if (ch === '{') {
            depth++;
          } else if (ch === '}') {
            depth--;
            if (depth === 0) {
              const end = i;
              const fullMatch = text.slice(start, end + 1);
              const skillInputRaw = text.slice(braceStart, end + 1);
              return { skillName, skillInputRaw, fullMatch };
            }
          }
          i++;
        }
        return null;
      };

      const invocation = extract(responseContent);
      if (invocation) {
        responseContent = await this.handleSkillInvocation(
          invocation.skillName,
          invocation.skillInputRaw,
          responseContent,
          routingCtx,
          invocation.fullMatch,
        );
      }

      // Add assistant response
      this.conversationHistory.push({
        id: uuidv4(),
        role: 'assistant',
        content: responseContent,
        timestamp: new Date(),
        metadata: { usage: result.usage },
      });

      this.emit('message', { role: 'assistant', content: responseContent });
      return responseContent;
    } catch (err) {
      this.logger.error(`LLM call failed: ${err}`);
      const errorMsg = `I encountered an error processing your message. Please try again.`;
      this.conversationHistory.push({
        id: uuidv4(),
        role: 'assistant',
        content: errorMsg,
        timestamp: new Date(),
        metadata: { error: String(err) },
      });
      this.emit('error', err);
      return errorMsg;
    }
  }

  /**
   * Multi-stage reasoning and verification loop.
   *
   * Stages:
   *  1. Plan generation
   *  2. Pre-execution self-reflection (up to maxReflectionPasses)
   *  3. Step-by-step execution with post-step verification (up to maxVerificationRetries)
   *  4. Final reflection
   *
   * Returns the assembled final response string.
   */
  private async runReasoningLoop(
    userMessage: string,
    contextMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    routingCtx: RoutingContext,
    recalledMemories: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    const throwIfAborted = () => {
      if (signal?.aborted) throw new Error('Request aborted');
    };
    const reasoningCfg = this.config.reasoning;
    const maxReflection = reasoningCfg.maxReflectionPasses;
    const maxRetries = reasoningCfg.maxVerificationRetries;

    // Build a lightweight LLM call wrapper bound to this routing context.
    const llmCallFn: LLMCallFn = (params) => routeLLMCall(params, routingCtx);

    const planner = new Planner(llmCallFn, this.logger);
    const executor = new Executor(llmCallFn, this.logger);

    // ── 1. Plan generation ────────────────────────────────────────────────────
    const plannerCtx: PlannerContext = {
      agentId: this.id,
      memories: recalledMemories,
    };

    throwIfAborted();
    let plan = await planner.generatePlan(userMessage, plannerCtx, contextMessages);

    // ── 2. Pre-execution reflection passes ────────────────────────────────────
    if (!limitReached(0, maxReflection)) {
      let reflectionCount = 0;
      while (!limitReached(reflectionCount, maxReflection)) {
        throwIfAborted();
        reflectionCount++;
        plan = await planner.reflectPlan(plan, plannerCtx, reflectionCount);
      }
    }

    // ── 3. Step-by-step execution + verification ──────────────────────────────
    const executionHistory: StepResult[] = [];

    // Work through plan steps; the plan may grow/shrink due to revisions.
    let stepIndex = 0;
    while (stepIndex < plan.steps.length) {
      const step = plan.steps[stepIndex];

      const execCtx: ExecutionContext = {
        agentId: this.id,
        conversationMessages: contextMessages,
      };

      // Execute the step (with retry support).
      throwIfAborted();
      let stepResult = await executor.executeStep(step, execCtx);

      // Run any skill invocations embedded in the raw output.
      if (stepResult.rawOutput) {
        const resolved = await this.resolveSkillInvocations(
          stepResult.rawOutput,
          routingCtx,
        );
        if (resolved !== stepResult.rawOutput) {
          stepResult = { ...stepResult, output: resolved, rawOutput: resolved };
          // Persist the skill result into conversation context.
          this.conversationHistory.push({
            id: uuidv4(),
            role: 'skill',
            content: resolved,
            timestamp: new Date(),
            metadata: { reasoning: true, stepId: step.id },
          });
        }
      }

      // ── Post-step verification ──────────────────────────────────────────────
      if (!limitReached(0, maxRetries)) {
        let retryCount = 0;
        let planRevised = false;

        while (true) {
          throwIfAborted();
          const verification = await executor.verifyStep(stepResult, plan, execCtx, retryCount + 1);

          // Optionally save a memory suggested by verification.
          if (verification.saveMemory && this.memoryStore) {
            await this.saveMemory({
              content: verification.saveMemory.content,
              tags: verification.saveMemory.tags,
              importance: 0.7,
            }).catch((e) => this.logger.warn(`Verification memory save failed: ${e}`));
          }

          if (verification.needsPlanRevision) {
            // Replace remaining steps with the revised plan.
            if (verification.revisedPlan) {
              const executedSteps = plan.steps.slice(0, stepIndex + 1);
              plan = {
                ...verification.revisedPlan,
                steps: [...executedSteps, ...verification.revisedPlan.steps],
              };
              this.logger.info(
                `[AgentInstance] Plan revised after step ${stepIndex + 1}: ` +
                  `total steps now ${plan.steps.length}`,
              );
            }
            planRevised = true;
            break;
          }

          if (!verification.shouldRetry) break;

          retryCount++;
          if (limitReached(retryCount, maxRetries)) {
            this.logger.warn(
              `[AgentInstance] Max verification retries (${String(maxRetries)}) reached ` +
                `for step "${step.description}" — continuing`,
            );
            break;
          }

          // Retry the step.
          this.logger.info(
            `[AgentInstance] Retrying step "${step.description}" ` +
              `(attempt ${retryCount + 1}) for agent=${this.id}`,
          );
          throwIfAborted();
          stepResult = await executor.executeStep(step, execCtx);

          if (stepResult.rawOutput) {
            const resolved = await this.resolveSkillInvocations(stepResult.rawOutput, routingCtx);
            if (resolved !== stepResult.rawOutput) {
              stepResult = { ...stepResult, output: resolved, rawOutput: resolved };
            }
          }
        }

        if (planRevised) {
          // Restart from the next step in the revised plan.
          stepIndex++;
          executionHistory.push(stepResult);
          continue;
        }
      }

      executionHistory.push(stepResult);
      stepIndex++;
    }

    // ── 4. Final reflection ───────────────────────────────────────────────────
    const finalExecCtx: ExecutionContext = {
      agentId: this.id,
      conversationMessages: contextMessages,
    };

    throwIfAborted();
    const finalResult = await executor.finalReflect(plan, executionHistory, finalExecCtx);

    if (finalResult.saveMemory && this.memoryStore) {
      await this.saveMemory({
        content: finalResult.saveMemory.content,
        tags: finalResult.saveMemory.tags,
        importance: 0.8,
      }).catch((e) => this.logger.warn(`Final reflection memory save failed: ${e}`));
    }

    // ── Assemble final response ───────────────────────────────────────────────
    const lastSuccessful = [...executionHistory].reverse().find((s) => s.success);
    const responseText =
      lastSuccessful?.output ??
      executionHistory[executionHistory.length - 1]?.output ??
      'I completed the requested task.';

    const suffix: string[] = [];
    if (!finalResult.satisfied && finalResult.unresolvedIssues.length > 0) {
      suffix.push(`\n\n⚠ Unresolved: ${finalResult.unresolvedIssues.join('; ')}`);
    }
    if (finalResult.proposedFollowUps.length > 0) {
      suffix.push(`\n\nSuggested follow-ups:\n${finalResult.proposedFollowUps.map((f) => `- ${f}`).join('\n')}`);
    }

    return responseText + suffix.join('');
  }

  /**
   * Scan `text` for [SKILL:...]{...} patterns and execute any found,
   * returning the text with invocation markers replaced by their outputs.
   * Preserves the original text when no skills are found.
   */
  private async resolveSkillInvocations(
    text: string,
    routingCtx: RoutingContext,
  ): Promise<string> {
    const extract = (src: string) => {
      const marker = '[SKILL:';
      const start = src.indexOf(marker);
      if (start === -1) return null;
      const nameStart = start + marker.length;
      const nameEnd = src.indexOf(']', nameStart);
      if (nameEnd === -1) return null;
      const skillName = src.slice(nameStart, nameEnd).trim();
      const braceStart = src.indexOf('{', nameEnd + 1);
      if (braceStart === -1) return null;

      let i = braceStart;
      let depth = 0;
      const len = src.length;
      while (i < len) {
        const ch = src[i];
        if (ch === '"') {
          i++;
          while (i < len) {
            if (src[i] === '\\') { i += 2; continue; }
            if (src[i] === '"') { i++; break; }
            i++;
          }
          continue;
        }
        if (ch === '{') { depth++; }
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            const fullMatch = src.slice(start, i + 1);
            const skillInputRaw = src.slice(braceStart, i + 1);
            return { skillName, skillInputRaw, fullMatch };
          }
        }
        i++;
      }
      return null;
    };

    let current = text;
    // Process up to 10 sequential skill invocations to avoid runaway loops.
    for (let guard = 0; guard < 10; guard++) {
      const inv = extract(current);
      if (!inv) break;
      current = await this.handleSkillInvocation(
        inv.skillName,
        inv.skillInputRaw,
        current,
        routingCtx,
        inv.fullMatch,
      );
    }
    return current;
  }

  /**
   * Handle a skill invocation detected in LLM output.
   * Supports both the new JSON protocol ({action, params}) and the legacy text protocol.
   */
  private async handleSkillInvocation(
    skillName: string,
    skillInput: string,
    originalResponse: string,
    routingCtx: RoutingContext,
    fullMatch?: string,
  ): Promise<string> {
    const registry = getSkillRegistry();
    const skill = registry.get(skillName);

    if (!skill) {
      this.logger.warn(`Skill "${skillName}" not found`);
      const toReplace = fullMatch || originalResponse.match(/\[SKILL:[^\]\{]+\]\{[^}]*\}/)?.[0] || '';
      if (toReplace) {
        return originalResponse.replace(toReplace, `[Skill "${skillName}" not found]`);
      }
      return originalResponse;
    }

    // Check verification before any execution
    const allowed = registry.isSkillAllowed(skillName, this.id);
    if (!allowed.allowed) {
      this.logger.warn(`Skill ${skillName} blocked: ${allowed.reason}`);
      this.emit('verification-required', { skillName, reason: allowed.reason });
      return originalResponse.replace(
        /\[SKILL:[^\]\{]+\]\{[^}]*\}/,
        `[Skill "${skillName}" requires verification: ${allowed.reason}]`,
      );
    }

    // Try to parse as new protocol (JSON with action/params)
    let parsedAction: { action?: string; params?: Record<string, any> } | null = null;
    try {
      const parsed = JSON.parse(skillInput);
      if (parsed && typeof parsed === 'object' && parsed.action) {
        parsedAction = parsed;
      }
    } catch {
      // Not JSON or no action field — use legacy protocol
    }

    if (skill.metadata.requiresCode && skill.metadata.entrypoint && parsedAction?.action) {
      // ── New subprocess protocol (v2) ──
      this.logger.info(`Invoking skill (v2): ${skillName} action=${parsedAction.action}`);

      const result = await registry.invokeSkill(
        this.id,
        skillName,
        parsedAction.action,
        parsedAction.params || {},
        { cwd: agentDir(this.id) },
      );

      const skillOutput = result.success
        ? `[Skill ${skillName} output]: ${JSON.stringify(result.output)}`
        : `[Skill ${skillName} error]: ${result.error}`;

      this.conversationHistory.push({
        id: uuidv4(),
        role: 'skill',
        content: skillOutput,
        timestamp: new Date(),
        metadata: { skillName, ...result.metadata },
      });

      // Ask LLM to incorporate skill output
      const followUpMessages = this.conversationHistory.map((m) => ({
        role: m.role === 'skill' ? ('assistant' as const) : (m.role as 'system' | 'user' | 'assistant'),
        content: m.content,
      }));

      const skillCtx: RoutingContext = {
        ...routingCtx,
        skillModel: skill.metadata.llmModel,
      };

      this.logger.debug(`Routing follow-up LLM call (v2 skill): messages=${followUpMessages.length} skillCtx=${JSON.stringify(skillCtx)}`);
      const followUp = await routeLLMCall({ messages: followUpMessages }, skillCtx);
      return followUp.content;
    } else if (skill.metadata.requiresCode && skill.metadata.entrypoint) {
      // ── Legacy subprocess protocol ──
      this.logger.info(`Executing skill (legacy): ${skillName}`);
      this.logger.info(`Legacy skill input for ${skillName}: ${String(skillInput).slice(0,200)}`);
      const execResult = await executeSkill(skill, {
        message: skillInput,
        context: {
          agentId: this.id,
          cwd: agentDir(this.id),
          system: {
            platform: process.platform,
            type: os.type(),
            release: os.release(),
            arch: os.arch(),
          },
        },
      });

      const skillOutput = execResult.success
        ? `[Skill ${skillName} output]: ${execResult.stdout}`
        : `[Skill ${skillName} error]: ${execResult.stderr || execResult.error}`;

      this.conversationHistory.push({
        id: uuidv4(),
        role: 'skill',
        content: skillOutput,
        timestamp: new Date(),
        metadata: { skillName, exitCode: execResult.exitCode, durationMs: execResult.durationMs },
      });

      const followUpMessages = this.conversationHistory.map((m) => ({
        role: m.role === 'skill' ? ('assistant' as const) : (m.role as 'system' | 'user' | 'assistant'),
        content: m.content,
      }));

      const skillCtx: RoutingContext = {
        ...routingCtx,
        skillModel: skill.metadata.llmModel,
      };

      this.logger.debug(`Routing follow-up LLM call (legacy skill): messages=${followUpMessages.length} skillCtx=${JSON.stringify(skillCtx)}`);
      const followUp = await routeLLMCall({ messages: followUpMessages }, skillCtx);
      return followUp.content;
    } else {
      // ── Prompt-only skill ──
      const prompt = getSkillPrompt(skill);
      this.logger.info(`Using prompt-only skill: ${skillName}`);

      const followUpMessages = this.conversationHistory.map((m) => ({
        role: m.role === 'skill' ? ('assistant' as const) : (m.role as 'system' | 'user' | 'assistant'),
        content: m.content,
      }));

      followUpMessages.push({ role: 'system', content: prompt });
      followUpMessages.push({ role: 'user', content: skillInput });

      const skillCtx: RoutingContext = {
        ...routingCtx,
        skillModel: skill.metadata.llmModel,
      };

      this.logger.debug(`Routing follow-up LLM call (prompt-only): messages=${followUpMessages.length} skillCtx=${JSON.stringify(skillCtx)}`);
      const followUp = await routeLLMCall({ messages: followUpMessages }, skillCtx);

      this.conversationHistory.push({
        id: uuidv4(),
        role: 'skill',
        content: `[Skill ${skillName} output]: ${followUp.content}`,
        timestamp: new Date(),
        metadata: { skillName },
      });

      return followUp.content;
    }
  }

  /**
   * Build a system message describing available skills.
   */
  private buildSkillInfo(): string | null {
    const registry = getSkillRegistry();
    const enabled = registry.getEnabledSkills(this.config);
    if (enabled.length === 0) return null;

    const lines = [
      'Available skills (invoke executable skills with [SKILL:<skillName>]{"action":"...","params":{...}}, invoke prompt-only skills with [SKILL:<skillName>]{input}):',
    ];
    for (const skill of enabled) {
      const type = skill.metadata.requiresCode ? '[executable]' : '[prompt-only]';
      lines.push(`- ${skill.metadata.name}: ${skill.metadata.description} ${type}`);
    }
    return lines.join('\n');
  }

  // ─── Memory API ───────────────────────────────────────────────────────────

  /**
   * Save a memory from the agent. Can be called by the agent loop
   * when shouldSave is set, or explicitly by skills/external code.
   */
  async saveMemory(req: Omit<MemorySaveRequest, 'agentId'>): Promise<MemoryRecord | null> {
    if (!this.memoryStore) return null;
    try {
      return await this.memoryStore.save({ ...req, agentId: this.id });
    } catch (err) {
      this.logger.warn(`Memory save failed (non-fatal): ${err}`);
      return null;
    }
  }

  /**
   * Search agent memories.
   */
  async searchMemories(query: string, tags?: string[], topK?: number): Promise<MemoryRecord[]> {
    if (!this.memoryStore) return [];
    try {
      return await this.memoryStore.search({
        agentId: this.id,
        query,
        tags,
        mode: 'hybrid',
        topK: topK ?? 5,
      });
    } catch (err) {
      this.logger.warn(`Memory search failed (non-fatal): ${err}`);
      return [];
    }
  }

  /** Get the memory store instance (for advanced use). */
  getMemoryStore(): MemoryStore | null {
    return this.memoryStore;
  }

  /** Simple event emitter. */
  on(event: string, handler: (...args: any[]) => void): void {
    const handlers = this.eventHandlers.get(event) || [];
    handlers.push(handler);
    this.eventHandlers.set(event, handlers);
  }

  private emit(event: string, ...args: any[]): void {
    const handlers = this.eventHandlers.get(event) || [];
    for (const handler of handlers) {
      try {
        handler(...args);
      } catch (err) {
        this.logger.error(`Event handler error for "${event}": ${err}`);
      }
    }
  }
}
