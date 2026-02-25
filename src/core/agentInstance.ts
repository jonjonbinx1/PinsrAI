/**
 * agentInstance.ts — Represents a running agent instance.
 * Manages the agent's lifecycle: SOUL loading, skill resolution, LLM routing, conversation.
 */

import { v4 as uuidv4 } from 'uuid';
import { SoulLoader, SoulContent } from './soulLoader';
import { AgentConfig, ReasoningLimit, loadAgentConfig } from './config';
import { getAgentLogger, getSystemLogger } from './logging';
import { ensureAgentDirs, agentDir } from './pinsrPaths';
import { routeLLMCall, RoutingContext } from './llmRouter';
import { getSkillRegistry } from './skillRegistry';
import { executeSkill, getSkillPrompt } from './skillExecutor';
import { SkillDefinition } from '../skills/skillTypes';
import * as winston from 'winston';
import { getMemoryStore, closeMemoryStore } from './memoryApi';
import { MemoryStore } from './memoryStore';
import { MemorySaveRequest, MemoryRecord } from './memoryTypes';
import { Planner, Plan, PlanStep, LLMCallFn, PlannerContext } from './planner';
import { Executor, StepResult, ExecutionContext, FailureDiagnosis } from './executor';
import { normalizeToolOutput } from './contextBuilder';
import { estimateTokens } from './tokenizer';
import * as os from 'os';
import * as path from 'path';
import { getToolCallTracker } from './toolCallTracker';

// ─── Constants ──────────────────────────────────────────────────────────────

/**
 * Maximum characters to retain from a prior-turn synthesis (assistant) message
 * when it is included in the executor context window.
 *
 * Rationale: small models (e.g. Qwen 14b) pattern-match on the longest text
 * block in context.  When a previous turn produced a verbose failure narration
 * it can flood the 6-message executor window and cause the model to echo the
 * explanation on the next turn instead of emitting a fresh skill invocation.
 * Skill outputs (role='skill') are preserved in full — they are authoritative
 * tool facts.  Pure assistant narration is the only category that is capped.
 */
const MAX_ASSISTANT_HISTORY_CHARS = 450;

// ─── Reasoning helpers ────────────────────────────────────────────────────────

/** Returns true when a counter has reached its configured limit. */
function limitReached(count: number, limit: ReasoningLimit): boolean {
  if (limit === 'unbounded') return false;
  return count >= limit;
}

/**
 * Resolve any relative path strings of the form "../../.." found inside
 * a JSON skill output to their absolute equivalents.
 *
 * Skills that perform filesystem operations sometimes return paths that are
 * relative to their own working directory (e.g. "../../../Documents/Notes/file.md").
 * If those paths are picked up verbatim and forwarded to a second skill the
 * receiving skill's path-traversal guard will reject them.  Resolving to an
 * absolute path before the output enters conversation context prevents that.
 */
function resolveRelativePathsInOutput(text: string): string {
  return text.replace(/"(\.\.[/\\][^"]+)"/g, (match, relPath) => {
    try {
      return JSON.stringify(path.resolve(relPath));
    } catch {
      return match;
    }
  });
}

/**
 * Convert an action name from snake_case or kebab-case into camelCase so that
 * skill entrypoints using camel-cased method names can still be reached when
 * the model outputs a different variant.  Exported so tests can exercise it.
 */
export function normalizeActionName(name: string): string {
  return name.replace(/[-_](\w)/g, (_, c) => c.toUpperCase());
}

/**
 * Classify whether a skill/tool error is transient (worth retrying) or
 * semantic (deterministic — retrying the identical call will fail again).
 *
 * Semantic errors include wrong action names, missing parameters, validation
 * failures, and structural issues that require a plan revision, not a retry.
 *
 * Exported so the reasoning loop and tests can use it directly.
 */
export function classifySkillError(errorText: string): 'transient' | 'semantic' {
  if (!errorText) return 'transient';
  const semanticPatterns = [
    /unknown action/i,
    /unsupported.{0,20}action/i,
    /action.{0,30}not (?:found|supported|available)/i,
    /missing required param/i,
    /params? validation failed/i,
    /rejected/i,
    /not a valid action/i,
    /Supported:/,
    /does not (?:support|implement|expose)/i,
    // Phantom invocation: model narrated the call instead of emitting the marker.
    /no invocation marker was emitted/i,
    /described the action in prose/i,
    /was required but/i,
    /require a skill invocation but none was made/i,
    /appears to require a skill invocation/i,
  ];
  for (const pattern of semanticPatterns) {
    if (pattern.test(errorText)) return 'semantic';
  }
  return 'transient';
}

/**
 * Compute an exponential-backoff delay for transient-error retries.
 *
 * Formula: min(base × 2^attempt, cap) with ±20 % jitter.
 * attempt=0 → ~500 ms, attempt=1 → ~1 s, attempt=2 → ~2 s, … cap=10 s.
 * Returns 0 for non-transient callers so the sleep can always be awaited.
 */
function transientRetryDelayMs(attempt: number): number {
  const base = 500;
  const cap = 10_000;
  const delay = Math.min(base * Math.pow(2, attempt), cap);
  return Math.floor(delay * (0.8 + Math.random() * 0.4));
}

/**
 * After this many consecutive per-step failures the reasoning loop discards
 * the current plan and regenerates a fresh one from scratch, incorporating
 * all accumulated failure learnings as additional context.
 */
const CONSECUTIVE_FAILURE_THRESHOLD = 3;

/**
 * Attempt to resolve a requested action name against an explicit list of
 * available actions for a skill.  Performs normalization/fuzzy matching and,
 * if still ambiguous, will ask the LLM for clarification.
 *
 * Returns the chosen action (which may be the original one if no suitable
 * match was found).  Side-effects:
 *  - logs info/warnings when a mapping or clarification occurs
 */
export async function resolveActionName(
  requested: string,
  skill: SkillDefinition,
  routingCtx: RoutingContext,
  signal?: AbortSignal,
  /** Optional: the step description that triggered this invocation, used to check semantic fit. */
  stepContext?: string,
): Promise<string> {
  let name = normalizeActionName(requested);
  const available = skill.metadata.actions?.map((a) => a.name) ?? [];

  // direct hit
  if (available.includes(name)) return name;

  // fuzzy: ignore dashes/underscores and compare lowercased
  const norm = name.replace(/[-_]/g, '').toLowerCase();
  const fuzzyMatches = available.filter(
    (a) => a.replace(/[-_]/g, '').toLowerCase() === norm,
  );
  if (fuzzyMatches.length === 1) {
    const mapped = fuzzyMatches[0];
      getSystemLogger().info(
        `[AgentInstance] Auto-mapped action "${requested}" -> "${mapped}" ` + 
          `for skill ${skill.metadata.name}`,
      );
      return mapped;
    }

    // if multiple fuzzy matches, pick the shortest or first
    if (fuzzyMatches.length > 1) {
      const mapped = fuzzyMatches.sort((a, b) => a.length - b.length)[0];     
      getSystemLogger().info(
        `[AgentInstance] Multiple fuzzy matches for action "${requested}", ` +
          `choosing "${mapped}"`,
      );
      return mapped;
    }

    // finally ask the LLM if we have any available actions
    if (available.length > 0) {
    try {
      // Build a richer per-action description when available so the LLM can judge
      // semantic category, not just name similarity.
      const actionDescriptions = skill.metadata.actions!
        .map((a) => `  ${a.name}: ${(a as any).purpose ?? a.name}`)
        .join('\n');
      const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
        {
          role: 'system',
          content:
            `You are a strict skill-action router. The requested action is "${requested}".` +
            (stepContext ? ` The step that triggered this invocation is: "${stepContext}".` : '') +
            ` The skill "${skill.metadata.name}" provides ONLY these actions:\n${actionDescriptions}` +
            `\n\nReturn the EXACT action name from that list that is SEMANTICALLY EQUIVALENT ` +
            `to the requested action — meaning it performs the SAME category of operation ` +
            `(file vs directory, read vs write, create vs delete, etc.).` +
            `\nRules:` +
            `\n- Do NOT substitute an action from a different operation category. ` +
            `A file-creation request must NEVER be mapped to a directory-creation action, ` +
            `and a write/append request must NEVER be mapped to a read or create action.` +
            `\n- If the step intends to create or write a FILE and no file-writing action is in the list, return NONE.` +
            `\n- If the step intends to save content into an existing file and no write action is in the list, return NONE.` +
            `\n- When uncertain, return NONE. A wrong mapping silently corrupts state; NONE triggers plan revision.` +
            `\nReply with ONLY the exact action name or the word NONE. No explanation.`,
        },
      ];
      const choice = await routeLLMCall({ messages }, routingCtx, signal);
      const reply = String(choice.content || '').trim();
      if (available.includes(reply)) {
        getSystemLogger().info(
          `[AgentInstance] LLM clarified action "${requested}" -> "${reply}"`,
        );
        return reply;
      }
      getSystemLogger().warn(
        `[AgentInstance] LLM did not return a valid action for "${requested}" (reply: ${reply})`,
      );
    } catch (e) {
      getSystemLogger().warn(
        `[AgentInstance] LLM clarification failed for action "${requested}": ${e}`,
      );
    }
  }

  return name;
}

/**
 * Lightweight params validator against a JSON Schema subset (no AJV dependency).
 * Checks: required fields, per-property type, additionalProperties:false, numeric min/max.
 * Returns a human-readable error string on failure, or null on success.
 */
function validateParamsSchema(
  params: Record<string, unknown>,
  schema: Record<string, unknown>,
): string | null {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const additionalPropertiesForbidden = schema.additionalProperties === false;

  // Check required fields
  for (const key of required) {
    if (params[key] === undefined || params[key] === null) {
      return `Missing required param "${key}"`;
    }
  }

  // Check types and numeric bounds
  for (const [key, propSchema] of Object.entries(props)) {
    const val = params[key];
    if (val === undefined || val === null) continue; // optional, already checked above
    const expected = propSchema.type as string | undefined;
    if (expected) {
      const actualType = Array.isArray(val) ? 'array' : typeof val;
      // JSON Schema uses "integer" for whole numbers
      if (expected === 'integer') {
        if (typeof val !== 'number' || !Number.isInteger(val)) {
          return `Param "${key}" must be an integer`;
        }
      } else if (expected !== actualType) {
        return `Param "${key}" must be of type ${expected} (got ${actualType})`;
      }
    }
    if (typeof val === 'number') {
      if (propSchema.minimum !== undefined && val < (propSchema.minimum as number)) {
        return `Param "${key}" must be >= ${propSchema.minimum}`;
      }
      if (propSchema.maximum !== undefined && val > (propSchema.maximum as number)) {
        return `Param "${key}" must be <= ${propSchema.maximum}`;
      }
    }
  }

  // Reject unknown keys when additionalProperties is false
  if (additionalPropertiesForbidden) {
    for (const key of Object.keys(params)) {
      if (!props[key]) {
        return `Unknown param "${key}" (additionalProperties is false)`;
      }
    }
  }

  return null;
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
  private pendingToolCallDecision: ((val: boolean) => void) | null = null;
  private memoryStore: MemoryStore | null = null;
  private memoryEnabled: boolean = true;

  constructor(agentId: string) {
    this.id = agentId;
    ensureAgentDirs(agentId);
    this.config = loadAgentConfig(agentId);
    this.soulLoader = new SoulLoader(agentId);
    this.logger = getAgentLogger(agentId);
  }

  /** Called by external code (IPC) to respond to a pending tool-call approval request. */
  respondToToolCall(decision: boolean): void {
    if (this.pendingToolCallDecision) {
      try {
        this.pendingToolCallDecision(decision);
      } catch (e) {
        this.logger.warn(`Error resolving tool-call decision: ${e}`);
      }
      this.pendingToolCallDecision = null;
    }
  }

  private awaitToolCallDecision(timeoutMs: number = 120000): Promise<boolean> {
    return new Promise((resolve) => {
      this.logger.info(`Awaiting user tool-call decision for agent=${this.id} (timeout=${timeoutMs}ms)`);
      this.pendingToolCallDecision = (v: boolean) => {
        this.logger.info(`User tool-call decision received for agent=${this.id}: ${!!v}`);
        resolve(!!v);
      };
      // Auto-decline after timeout
      setTimeout(() => {
        if (this.pendingToolCallDecision) {
          this.pendingToolCallDecision = null;
          this.logger.info(`Tool-call decision timed out for agent=${this.id}; auto-declining`);
          resolve(false);
        }
      }, timeoutMs);
    });
  }

  /**
   * If the assistant output is a machine-oriented JSON (e.g. { action, params }),
   * extract a human-friendly message. Returns the original text when not
   * recognized as machine JSON.
   */
  private sanitizeAssistantOutput(text: string): string {
    if (typeof text !== 'string') return String(text);
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        // If it's a machine action with a user-facing message, show that.
        if (typeof parsed.params === 'object' && typeof parsed.params.message === 'string') {
          return parsed.params.message;
        }
        if (typeof parsed.action === 'string') {
          // Short readable fallback for generic actions.
          return `[Machine action: ${parsed.action}]`;
        }
      }
    } catch {
      // not JSON — leave as-is
    }
    return text;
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

      // Reset per-agent tool-call counts for a fresh session
      try {
        getToolCallTracker().resetAgent(this.id);
        this.logger.debug('Per-agent tool-call counter reset on agent start');
      } catch (err) {
        this.logger.debug(`Failed to reset tool-call counter on start: ${err}`);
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

  /** Reset this agent's tool-call counter (user-requested). */
  resetToolCalls(): void {
    try {
      getToolCallTracker().resetAgent(this.id);
      this.logger.info('Tool-call counter reset by request');
      this.emit('tool-calls-reset');
    } catch (err) {
      this.logger.warn(`Failed to reset tool-call counter: ${err}`);
    }
  }

  /** Get conversation history. */
  getHistory(): ConversationMessage[] {
    // Normalize history for UI consumption:
    // - Keep `skill` entries as-is when they are clearly skill outputs (start with "[Skill ").
    // - If a `skill` entry does not follow the expected skill-output prefix, it's
    //   likely assistant text that was stored under `skill` by mistake; present
    //   it to the UI as an `assistant` message to avoid green-status styling.
    return this.conversationHistory.map((m) => {
      if (m.role === 'skill' && typeof m.content === 'string' && !m.content.startsWith('[Skill ')) {
        return { ...m, role: 'assistant' } as ConversationMessage;
      }
      return { ...m } as ConversationMessage;
    });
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

    // Gap 2 — Conversation Summarization: if conversationHistory non-system content
    // has grown beyond the configured token threshold, compress the oldest turns
    // into a rolling summary message before building the LLM context.
    await this.maybeSummarizeConversation(routingCtx, signal);

    // Build messages for LLM.
    // Skill outputs (role='skill') pass through unmodified — they are
    // authoritative tool facts and must not be truncated.
    // Plain assistant messages (synthesis narration from prior turns) are
    // capped at MAX_ASSISTANT_HISTORY_CHARS so a verbose failure explanation
    // from a previous turn cannot flood the executor context window and cause
    // the model to echo the error pattern instead of generating a new skill
    // invocation (context drift).
    const messages = this.conversationHistory.map((m) => {
      let content = m.content;
      if (
        m.role === 'assistant' &&
        content.length > MAX_ASSISTANT_HISTORY_CHARS
      ) {
        content = content.slice(0, MAX_ASSISTANT_HISTORY_CHARS) + ' … [previous response truncated for context]';
      }
      return {
        role: m.role === 'skill' ? ('assistant' as const) : (m.role as 'system' | 'user' | 'assistant'),
        content,
      };
    });

    // ── Pre-action recall: inject relevant memories into context ──
    let recalledMemoryStrings: string[] = [];
    if (this.memoryStore) {
      try {
        const memories = await this.memoryStore.search({
          agentId: this.id,
          query: userMessage,
          mode: 'hybrid',
          topK: this.config.context.memoryRecallTopK,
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
        const rawResponse = await this.runReasoningLoop(
          userMessage,
          messages,
          routingCtx,
          recalledMemoryStrings,
          signal,
        );

        // Sanitize the raw response for human consumption.
        const sanitized = this.sanitizeAssistantOutput(rawResponse);

        // If the last stored message is the same raw response (often a raw
        // final reflection), replace it with the sanitized text and emit once.
        const lastIdx = this.conversationHistory.length - 1;
        const lastMsg = this.conversationHistory[lastIdx];
        const isDuplicateRaw = lastMsg && lastMsg.role === 'assistant' && lastMsg.content === rawResponse;

        if (isDuplicateRaw) {
          // Replace the raw reflection in-place with the sanitized text.
          this.conversationHistory[lastIdx] = {
            ...lastMsg,
            content: sanitized,
            metadata: { ...(lastMsg.metadata || {}), sanitized: true },
          };
          this.emit('message', { role: 'assistant', content: sanitized });
        } else {
          this.conversationHistory.push({
            id: uuidv4(),
            role: 'assistant',
            content: sanitized,
            timestamp: new Date(),
            metadata: { reasoning: true, sanitized: true },
          });
          this.emit('message', { role: 'assistant', content: sanitized });
        }

        return rawResponse;
      } catch (err) {
        // Abort errors must not fall through to the standard LLM path.
        if (signal?.aborted || (err instanceof Error && /aborted/i.test(err.message))) throw err;
        this.logger.error(`Reasoning loop failed, falling back to direct LLM call: ${err}`);
        // Fall through to the standard single-call path below.
      }
    }

    // ── Standard (non-reasoning) path ─────────────────────────────────────────
    try {
      this.logger.debug(`Routing initial LLM call: messages=${messages.length} routingCtx=${JSON.stringify(routingCtx)}`);
      const result = await routeLLMCall({ messages }, routingCtx, signal);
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
          signal,
        );
      }

      // Sanitize assistant response to avoid surfacing machine JSON.
      const sanitized = this.sanitizeAssistantOutput(responseContent);

      this.conversationHistory.push({
        id: uuidv4(),
        role: 'assistant',
        content: sanitized,
        timestamp: new Date(),
        metadata: { usage: result.usage, sanitized: sanitized !== responseContent },
      });

      this.emit('message', { role: 'assistant', content: sanitized });
      return responseContent;
    } catch (err) {
      // Abort errors must propagate so the caller (IPC handler) can clean up correctly.
      if (signal?.aborted || (err instanceof Error && /aborted/i.test(err.message))) throw err;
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
   * The loop is now *truly sequential*:
   *   1. Generate an initial plan (only the first step is retained).
   *   2. Optionally reflect on that step (maxReflectionPasses).
   *   3. Execute the current step.
   *   4. After each successful execution, ask the LLM to reason about the
   *      final intent and decide either a) what the next concrete step should
   *      be or b) whether the last step needs to be retried with a different
   *      approach.  Only a single next step is ever queued; additional
   *      planning happens later, keeping the agent flexible and avoiding
   *      blind adherence to an outdated full plan.
   *   5. Repeat step 3 until the intent is satisfied or the step/retry limits
   *      are reached (governed by maxVerificationRetries/settings).
   *   6. Perform a final reflection before producing the response.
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
    const contextCfg = this.config.context;

    // Build a lightweight LLM call wrapper bound to this routing context
    // and the current AbortSignal so in-flight LLM requests can be cancelled.
    const llmCallFn: LLMCallFn = (params) => routeLLMCall(params, routingCtx, signal);

    const planner = new Planner(llmCallFn, this.logger);
    const executor = new Executor(llmCallFn, this.logger);

    // ── 1. Plan generation ────────────────────────────────────────────────────
    // Resolve soul prompt and runtime-reported skills so the planner receives
    // a clean, fully seeded context (no conversation history).
    const soulPrompt = this.soulLoader.getContent().raw ?? '';
    const skillRegistry = getSkillRegistry();
    const enabledSkills = skillRegistry.getEnabledSkills(this.config);
    const availableSkills = enabledSkills.map((s) => ({
      name: s.metadata.name,
      description: s.metadata.description,
      requiresCode: s.metadata.requiresCode ?? false,
      prompt: s.prompt,
      usage: s.metadata.usage,
      // Expose only the planner-relevant subset of each action (name, purpose, examples).
      actions: s.metadata.actions?.map((a) => ({
        name: a.name,
        purpose: a.purpose,
        examples: a.examples,
      })),
    }));

    const plannerCtx: PlannerContext = {
      agentId: this.id,
      memories: recalledMemories,
      soulPrompt,
      availableSkills,
    };

    // Prepare a skill-info string for executor steps so the LLM always sees
    // the currently enabled skills (mitigates hallucination).  We call the
    // same helper used in non-reasoning path since it already formats names
    // and descriptions.
    const skillInfo = this.buildSkillInfo() || undefined;

    throwIfAborted();
    // generatePlan now uses a clean, history-free context (see contextBuilder).
    let plan = await planner.generatePlan(userMessage, plannerCtx);
    // Immediately trim the high‑level plan to only the first step.  We will
    // compute subsequent actions dynamically after each execution. This
    // prevents the agent from blindly following an initial multi-step plan
    // even when the situation changes.
    // Emit the full high-level plan so the UI shows the complete strategy.
    // Individual remaining steps will be grounded and refined by the ReAct
    // reasoning node as execution proceeds and tool results arrive.
    this.emit('plan', plan);

    // ── 2. Pre-execution reflection passes ────────────────────────────────────
    if (!limitReached(0, maxReflection)) {
      let reflectionCount = 0;
      while (!limitReached(reflectionCount, maxReflection)) {
        throwIfAborted();
        reflectionCount++;
        plan = await planner.reflectPlan(plan, plannerCtx, reflectionCount);
        // update listeners after each reflection
        this.emit('plan', plan);
      }
    }

    // ── 3. Step-by-step execution + verification ──────────────────────────────
    const executionHistory: StepResult[] = [];

    // Track last tool call/result for the executor context window.
    let lastToolCall: string | undefined;
    let lastToolResult: string | undefined;

    // Work through plan steps; the plan may grow/shrink due to revisions.

    // Completed-step cache: maps normalised step description → output for the
    // current run.  When the planner generates a duplicate step (e.g. after an
    // unnecessary plan revision), the cached result is returned immediately so
    // the agent never re-executes the same read/check/write operation twice.
    const completedStepsCache = new Map<string, string>();

    let stepIndex = 0;
    /** Running count of consecutive failed steps. Resets to 0 on any skill success. */
    let consecutiveFailures = 0;
    while (stepIndex < plan.steps.length) {
      const step = plan.steps[stepIndex];

      // Dedup guard: if an identical step was already completed in this run,
      // return the cached result immediately and advance without re-executing.
      const cacheKey = step.description.trim().toLowerCase();
      const cachedOutput = completedStepsCache.get(cacheKey);
      if (cachedOutput !== undefined) {
        this.logger.info(
          `[AgentInstance] Step "${step.description}" already completed (cached), skipping re-execution`,
        );
        executionHistory.push({
          stepId: step.id,
          stepDescription: step.description,
          success: true,
          output: cachedOutput,
        });
        stepIndex++;
        continue;
      }

      // Base execution context; includes token budget for Gap 1 windowing.
      let execCtx: ExecutionContext = {
        agentId: this.id,
        conversationMessages: contextMessages,
        lastToolCall,
        lastToolResult,
        skillInfo,
        windowSize: contextCfg.executorWindowSize,
        maxToolOutputChars: contextCfg.maxToolOutputChars,
        contextTokenBudget: contextCfg.contextTokenBudget,
        // Dynamic skill selection: pass runtime-available skills so the executor
        // can ask the LLM which skill/action best fits each step rather than
        // relying on [SKILL:...] markers embedded in the plan.
        availableSkills,
        // Thread the original user intent so every skill-selection sub-call
        // can anchor its decision to what the user actually asked for.
        originalQuery: userMessage,
      };

      // Gap 11 — Per-step memory recall: search for memories specifically
      // relevant to this individual plan step before executing it, so the
      // executor receives targeted context beyond just the initial user query.
      if (contextCfg.perStepMemoryRecall && this.memoryStore) {
        try {
          const stepMemories = await this.memoryStore.search({
            agentId: this.id,
            query: step.description,
            mode: 'hybrid',
            topK: contextCfg.perStepMemoryTopK,
          });
          if (stepMemories.length > 0) {
            const stepMemoryBlock = stepMemories
              .map((m) => `[Step memory] ${m.content}`)
              .join('\n');
            execCtx = {
              ...execCtx,
              conversationMessages: [
                ...execCtx.conversationMessages,
                {
                  role: 'system' as const,
                  content: `Memories relevant to step "${step.description}":\n${stepMemoryBlock}`,
                },
              ],
            };
          }
        } catch (e) {
          this.logger.warn(`[AgentInstance] Per-step memory recall failed (non-fatal): ${e}`);
        }
      }

      // Execute the step (with retry support).
      // Skill selection is handled inside executor.executeStep: when
      // context.availableSkills is provided and the step has no explicit
      // skillHint, the executor runs a lightweight skill-routing sub-call
      // before executing and retries phantom invocations automatically.
      throwIfAborted();

      let stepResult: StepResult;
      {
        stepResult = await executor.executeStep(step, execCtx);

        // Run any skill invocations embedded in the raw output.
        if (stepResult.rawOutput) {
          const resolved = await this.resolveSkillInvocations(stepResult.rawOutput, routingCtx, signal, step.description);
          if (resolved !== stepResult.rawOutput) {
            // Resolve any relative "../../.." path strings in the raw output to
            // absolute paths before they enter context.  Without this, a second
            // skill that receives the path from context will hit a path-traversal
            // guard and fail (e.g. editor-skill rejects paths containing "..").
            const absoluteResolved = resolveRelativePathsInOutput(resolved);
            // Normalize output before storing — strip ANSI, truncate, collapse stack traces.
            const normalizedOutput = normalizeToolOutput(absoluteResolved, contextCfg.maxToolOutputChars);
            stepResult = { ...stepResult, output: normalizedOutput, rawOutput: absoluteResolved };

            // If any of the resolved skill outputs indicate a failure, mark the
            // step as failed so the verification logic can handle retries or
            // plan revision appropriately.  This avoids relying solely on the
            // verification LLM to notice skill failures.  We look for the
            // common error pattern as well as explicit "rejected"/"denied"
            // messages that arise from parameter validation or other checks.
            // The regex intentionally does *not* match legitimate success
            // output blocks which typically begin with `[Skill <name> output]`.
            const failurePattern = /\[Skill [^\]]+\s(?:error|rejected|denied)/i;
            if (failurePattern.test(normalizedOutput)) {
              stepResult.success = false;
              stepResult.error = normalizedOutput;
            }
            // Additional heuristic: fs-skill sometimes erroneously creates a
            // directory when a file was expected.  The JSON output may include
            // `isDirectory:true`.  Treat that as a failure as well.
            try {
              const parsed = JSON.parse(normalizedOutput.replace(/^\[Skill [^\]]+ output\]:\s*/, ''));
              if (
                parsed &&
                typeof parsed === 'object' &&
                parsed.created &&
                parsed.isDirectory
              ) {
                stepResult.success = false;
                stepResult.error = `Skill created directory instead of file: ${JSON.stringify(parsed)}`;
              }
            } catch {
              /* ignore non-json output */
            }

            // Update last-tool tracking for the next executor context window.
            lastToolCall = step.description;
            lastToolResult = normalizedOutput;
            consecutiveFailures = 0; // A confirmed skill result resets the failure streak.

            // Auto-persist normalized tool output for long-plan recall.
            if (contextCfg.autoPersistToolOutputs && this.memoryStore) {
              await this.saveMemory({
                content: `[Step "${step.description}" output]: ${normalizedOutput}`,
                tags: ['tool-output', 'execution'],
                importance: 0.5,
              }).catch((e) => this.logger.warn(`Auto-persist tool output failed: ${e}`));
            }

            // Persist the normalized skill result into conversation context.
            this.conversationHistory.push({
              id: uuidv4(),
              role: 'skill',
              content: `[Skill output]: ${normalizedOutput}`,
              timestamp: new Date(),
              metadata: { reasoning: true, stepId: step.id },
            });

            // ── ReAct reasoning node (loop steps 2.3 → 2.7) ─────────────────
            // After every confirmed skill output, run the dedicated inter-step
            // reasoning node. This is the core of the ReAct (Reason + Act) loop:
            //
            //   2.3  Reason on the outcome of the action just performed.
            //   2.4  Determine the next step based on that reasoning.
            //   2.5  Align the next step with the user's original intent.
            //   2.6  Adjust the high-level plan with concrete, grounded steps.
            //   2.7  Check the stop condition: if the user's complete intent is
            //         satisfied, truncate the remaining plan so the while-loop
            //         exits naturally after this step's advance.
            //
            // Verification (below) is now error-only: it handles retries and
            // semantic-error recovery for FAILED steps only. This node handles
            // all post-success reasoning.
            if (stepResult.success && !stepResult.error) {
              const remainingAfterThis = plan.steps.slice(stepIndex + 1);
              throwIfAborted();
              try {
                // Build compact execution history for the reasoning node.
                const completedStepsForReasoning = executionHistory.map((s) => ({
                  description: s.stepDescription,
                  output: s.output ?? s.error ?? '',
                  success: s.success,
                }));
                // Include the step just finished (not yet in executionHistory).
                completedStepsForReasoning.push({
                  description: step.description,
                  output: normalizedOutput,
                  success: true,
                });

                const stepReasoning = await executor.reasonOnStepResult(
                  userMessage,
                  completedStepsForReasoning,
                  normalizedOutput,
                  remainingAfterThis,
                  execCtx,
                );

                if (stepReasoning.intentSatisfied) {
                  // Verify there are no failed steps hidden in history; if there are,
                  // the LLM likely hallucinated completion and we must replan.
                  const hadFailures = executionHistory.some((r) => !r.success);
                  if (hadFailures) {
                    this.logger.warn(
                      `[AgentInstance] Reasoning claimed intent satisfied despite ` +
                        `previous step failure; forcing replanning. history=${JSON.stringify(
                          executionHistory.map((r) => ({ desc: r.stepDescription, ok: r.success })),
                        )}`,
                    );
                  }
                  if (hadFailures) {
                    // regenerate entire plan from scratch and restart from current point
                    const executed = plan.steps.slice(0, stepIndex + 1);
                    const newPlan = await planner.generatePlan(userMessage, plannerCtx);
                    plan = { ...newPlan, steps: [...executed, ...newPlan.steps] };
                    this.emit('plan', plan);
                  } else {
                    // ── Stop condition met (2.7) ────────────────────────────
                    this.logger.info(
                      `[AgentInstance] ReAct stop condition: intent satisfied after step ` +
                        `${stepIndex + 1}. (${stepReasoning.reasoning})`,
                    );
                    plan = { ...plan, steps: plan.steps.slice(0, stepIndex + 1) };
                    this.emit('plan', plan);
                  }
                } else {
                  // if reasoning produced no next steps but intent still unsatisfied,
                  // fall back to regenerating a new high‑level plan (fail-safe).
                  if (stepReasoning.nextSteps.length === 0) {
                    this.logger.warn(
                      `[AgentInstance] Reasoning returned no next steps while intent ` +
                        `not satisfied; generating a fresh follow-up step based on recent results.`,
                    );
                    const executed = plan.steps.slice(0, stepIndex + 1);
                    // Build a simple augmented query that includes the history of
                    // completed steps (descriptions + outputs) so the planner can
                    // propose a better next action or a retry of the previous one.
                    const historyEntries = completedStepsForReasoning.map(
                      (s, i) => `${i + 1}. ${s.description} -> ${s.output}`,
                    );
                    let augmentedQuery = userMessage;
                    if (historyEntries.length > 0) {
                      augmentedQuery +=
                        '\n\nPrevious attempts/results:\n' +
                        historyEntries.join('\n');
                    }
                    const newPlan = await planner.generatePlan(augmentedQuery, plannerCtx);
                    // Keep the full regenerated plan; the ReAct node will
                    // continue to ground and refine remaining steps after each
                    // confirmed tool result.
                    plan = { ...newPlan, steps: [...executed, ...newPlan.steps] };
                    this.emit('plan', plan);
                  } else {
                    // ── Update plan with concrete next steps (2.6) ─────────
                    // The ReAct reasoning node returns all next steps it believes
                    // are needed; keep the full set so the agent maintains a
                    // complete forward-looking plan while still grounding each
                    // step in the most recent tool result.
                    const executedSoFar = plan.steps.slice(0, stepIndex + 1);
                    const nextSteps = stepReasoning.nextSteps;
                    plan = {
                      ...plan,
                      steps: [...executedSoFar, ...nextSteps],
                    };
                    this.logger.info(
                      `[AgentInstance] ReAct plan updated after step ${stepIndex + 1}: ` +
                        `${remainingAfterThis.length} → ${nextSteps.length} remaining step(s). ` +
                        `Reasoning: ${stepReasoning.reasoning}`,
                    );
                    this.emit('plan', plan);
                  }
                }
              } catch (reasonErr) {
                if (
                  signal?.aborted ||
                  (reasonErr instanceof Error && /aborted/i.test(reasonErr.message))
                ) throw reasonErr;
                this.logger.warn(`[AgentInstance] ReAct reasoning step failed (non-fatal): ${reasonErr}`);
              }
            }
          }
          // Missing-hint guard: step description refers to an external file/folder
          // action but no skill invocation was resolved. This is a fallback for
          // configurations where skill context was unavailable to the executor.
          // The verification loop will request a plan revision with proper skill hints.
          else if (
            !step.skillHint &&
            /\b(create|write|append|delete|modify|open|save)\b/i.test(step.description) &&
            /\b(file|folder|directory|note|document)\b/i.test(step.description) &&
            !/\[Skill [^\]]+ output\]/i.test(stepResult.rawOutput)
          ) {
            stepResult = {
              ...stepResult,
              success: false,
              error: `Step appears to require a skill invocation but none was made. ` +
                `Description: "${step.description}"`,
            };
          }
        }
      }

      // ── Post-step failure handling ────────────────────────────────────────
      //
      // Industry-standard Reason+Act failure recovery:
      //   1. Diagnose   — LLM root-cause analysis before any retry decision.
      //   2. Classify   — transient (retry with backoff) vs semantic (revise plan).
      //   3. Consecutive-failure guard — regenerate the entire plan if N steps
      //      fail in a row, supplying accumulated failure context to the planner.
      //   4. Retry loop — for transient errors, back off and re-attempt with the
      //      diagnosed fix injected into execution context.
      //   5. verifyStep  — regardless of retry outcome, ask the LLM whether the
      //      remaining plan is still structurally valid.
      if (!stepResult.success) {
        consecutiveFailures++;

        // ── Consecutive-failure guard ─────────────────────────────────────
        // When too many steps fail in a row the current plan is likely wrong.
        // Regenerate from scratch, supplying all prior failures as context.
        if (consecutiveFailures >= CONSECUTIVE_FAILURE_THRESHOLD) {
          this.logger.warn(
            `[AgentInstance] ${consecutiveFailures} consecutive failures — ` +
              `regenerating plan from scratch for agent=${this.id}`,
          );
          const failureContext = executionHistory
            .filter((r) => !r.success)
            .map((r, i) => `${i + 1}. "${r.stepDescription}": ${r.error ?? '(unknown error)'}`)
            .join('\n');
          const recoveryQuery =
            `${userMessage}\n\nPrevious execution attempts failed:\n${failureContext}\n` +
            `Please devise an alternative approach that avoids the above failures.`;
          try {
            throwIfAborted();
            const recoveryPlan = await planner.generatePlan(recoveryQuery, plannerCtx);
            const alreadyExecuted = plan.steps.slice(0, stepIndex);
            plan = { ...recoveryPlan, steps: [...alreadyExecuted, ...recoveryPlan.steps] };
            consecutiveFailures = 0;
            this.emit('plan', plan);
            // Restart execution from the newly generated first recovery step
            // (do not advance stepIndex — the new plan replaces from this slot).
            executionHistory.push(stepResult);
            stepIndex++;
            continue;
          } catch (regErr) {
            if (signal?.aborted || (regErr instanceof Error && /aborted/i.test(regErr.message)))
              throw regErr;
            this.logger.warn(`[AgentInstance] Recovery plan generation failed: ${regErr}`);
            // fall through to normal retry/verification below
          }
        }

        if (!limitReached(0, maxRetries)) {
          // ── Step 1: Diagnose the failure ────────────────────────────────
          throwIfAborted();
          let diagnosis: FailureDiagnosis | null = await executor
            .diagnoseFailure(stepResult, plan, execCtx)
            .catch((diagErr) => {
              if (signal?.aborted || (diagErr instanceof Error && /aborted/i.test(diagErr.message)))
                throw diagErr;
              this.logger.warn(
                `[AgentInstance] Failure diagnosis threw unexpectedly: ${diagErr}`,
              );
              return null;
            });

          // Fallback to static classifier when diagnosis unavailable.
          if (!diagnosis) {
            const staticClass = classifySkillError(stepResult.error ?? '');
            diagnosis = {
              errorCategory: staticClass === 'semantic' ? 'semantic' : 'transient',
              rootCause: stepResult.error ?? '',
              canRetry: staticClass !== 'semantic',
              suggestedFix: staticClass === 'semantic'
                ? 'Revise the plan step with correct action/params.'
                : 'Retry the step.',
              needsPlanRevision: staticClass === 'semantic',
            };
          }

          this.logger.info(
            `[AgentInstance] Failure diagnosis for "${step.description}": ` +
              `category=${diagnosis.errorCategory}, canRetry=${diagnosis.canRetry}, ` +
              `rootCause="${diagnosis.rootCause}"`,
          );

          let retryCount = 0;
          let planRevised = false;

          // ── Step 2: Semantic errors → skip straight to plan revision ────
          // Semantic errors (wrong action, bad params, etc.) are deterministic.
          // Retrying the identical call will produce the identical failure.
          // Ask the verifier to give us a working revised plan immediately.
          if (!diagnosis.canRetry || diagnosis.errorCategory === 'semantic') {
            this.logger.info(
              `[AgentInstance] Semantic failure — requesting plan revision without retry ` +
                `for step "${step.description}"`,
            );
            throwIfAborted();
            const verification = await executor.verifyStep(
              stepResult,
              plan,
              execCtx,
              1,
              stepIndex,
            );
            if (verification.saveMemory && this.memoryStore) {
              await this.saveMemory({
                content: verification.saveMemory.content,
                tags: verification.saveMemory.tags,
                importance: 0.7,
              }).catch((e) => this.logger.warn(`Verification memory save failed: ${e}`));
            }
            if (verification.needsPlanRevision && verification.revisedPlan) {
              const executedSteps = plan.steps.slice(0, stepIndex + 1);
              plan = {
                ...verification.revisedPlan,
                steps: [...executedSteps, ...verification.revisedPlan.steps],
              };
              this.logger.info(
                `[AgentInstance] Plan revised (semantic error) after step ${stepIndex + 1}: ` +
                  `total steps now ${plan.steps.length}`,
              );
              this.emit('plan', plan);
              planRevised = true;
            }
          } else {
            // ── Step 3: Transient errors → retry with backoff + context ──
            while (true) {
              throwIfAborted();

              // Backoff before verifying or retrying to let transient
              // conditions (rate limits, flaky network) resolve.
              if (retryCount > 0 || diagnosis.errorCategory === 'transient') {
                const delayMs = transientRetryDelayMs(retryCount);
                this.logger.info(
                  `[AgentInstance] Transient error — backing off ${delayMs} ms before ` +
                    `retry attempt ${retryCount + 1} of step "${step.description}"`,
                );
                await new Promise<void>((res) => setTimeout(res, delayMs));
              }

              // Inject diagnosis context so the executor LLM knows what went
              // wrong and can apply the suggested fix on the next attempt.
              const failureContextMsg = {
                role: 'system' as const,
                content:
                  `Previous attempt of this step failed.\n` +
                  `Root cause: ${diagnosis.rootCause}\n` +
                  `Suggested fix: ${diagnosis.suggestedFix}\n` +
                  `Do NOT repeat the same mistake. Apply the fix above.`,
              };
              const enrichedExecCtx: ExecutionContext = {
                ...execCtx,
                conversationMessages: [
                  ...execCtx.conversationMessages,
                  failureContextMsg,
                ],
              };

              throwIfAborted();
              const verification = await executor.verifyStep(
                stepResult,
                plan,
                enrichedExecCtx,
                retryCount + 1,
                stepIndex,
              );

              if (verification.saveMemory && this.memoryStore) {
                await this.saveMemory({
                  content: verification.saveMemory.content,
                  tags: verification.saveMemory.tags,
                  importance: 0.7,
                }).catch((e) => this.logger.warn(`Verification memory save failed: ${e}`));
              }

              if (verification.needsPlanRevision) {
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
                  this.emit('plan', plan);
                }
                planRevised = true;
                break;
              }

              if (!verification.shouldRetry) break;

              if (limitReached(retryCount, maxRetries)) {
                this.logger.warn(
                  `[AgentInstance] Max retries (${String(maxRetries)}) reached ` +
                    `for step "${step.description}" — continuing`,
                );
                break;
              }

              retryCount++;
              this.logger.info(
                `[AgentInstance] Retrying step "${step.description}" ` +
                  `(attempt ${retryCount + 1}) for agent=${this.id}`,
              );
              throwIfAborted();
              stepResult = await executor.executeStep(step, enrichedExecCtx);
              if (stepResult.rawOutput) {
                const resolved = await this.resolveSkillInvocations(
                  stepResult.rawOutput,
                  routingCtx,
                  signal,
                  step.description,
                );
                if (resolved !== stepResult.rawOutput) {
                  stepResult = { ...stepResult, output: resolved, rawOutput: resolved };
                }
              }
              // If the retry succeeded, break out so the step advances normally.
              if (stepResult.success) {
                consecutiveFailures = 0;
                break;
              }
            }
          }

          if (planRevised) {
            completedStepsCache.set(step.description.trim().toLowerCase(), stepResult.output ?? '');
            executionHistory.push(stepResult);
            stepIndex++;
            continue;
          }
        }
      }

      // Cache the result so duplicate steps generated by over-eager plan
      // revisions are short-circuited on subsequent iterations.
      completedStepsCache.set(step.description.trim().toLowerCase(), stepResult.output ?? '');
      executionHistory.push(stepResult);
      stepIndex++;
    }

    // ── 4. Final reflection ───────────────────────────────────────────────────
    const finalExecCtx: ExecutionContext = {
      agentId: this.id,
      conversationMessages: contextMessages,
      lastToolCall,
      lastToolResult,
      skillInfo,
      windowSize: contextCfg.executorWindowSize,
      maxToolOutputChars: contextCfg.maxToolOutputChars,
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

    // If the final reflection could not be parsed as structured JSON,
    // surface the raw LLM output as an assistant message so the chat UI
    // still shows the model's final thoughts.
    if (finalResult.parseFailed && finalResult.rawReflection) {
      const raw = finalResult.rawReflection;
      this.conversationHistory.push({
        id: uuidv4(),
        role: 'assistant',
        content: raw,
        timestamp: new Date(),
        metadata: { finalReflectionRaw: true },
      });
      // Do not emit here — let the canonical emission point in `processMessage()`
      // handle notifying listeners to avoid duplicate final outputs.
    }

    // ── Assemble final response ───────────────────────────────────────────────
    //
    // Grounding strategy: separate tool-confirmed outcomes (externally verified
    // skill results) from pure LLM narration.  The synthesis LLM is given the
    // confirmed facts first so it cannot produce a response that contradicts
    // what a skill actually returned. This mirrors the tool-use grounding
    // pattern used by Claude and OpenAI agents: the model's final message is
    // always anchored to the raw tool result, not to a higher-level assessment.

    // Steps whose output was confirmed by a real skill invocation (contains the
    // normalised "[Skill ... output]:" prefix written by resolveSkillInvocations).
    const confirmedSkillOutcomes = executionHistory
      .filter((s) => s.success && s.output && /\[Skill [^\]]+ output\]/i.test(s.output))
      .map((s, i) => `${i + 1}. ${s.stepDescription}\n   Confirmed: ${s.output}`);

    // Steps that produced LLM narration only (no external skill confirmation).
    const narrationOutcomes = executionHistory
      .filter((s) => s.success && s.output && !/\[Skill [^\]]+ output\]/i.test(s.output))
      .map((s, i) => `${i + 1}. ${s.stepDescription}`);

    // Steps that failed.
    const failedSteps = executionHistory
      .filter((s) => !s.success)
      .map((s, i) => `${i + 1}. ${s.stepDescription}\n   Error: ${s.error ?? '(unknown)'}`);

    if (failedSteps.length > 0) {
      this.logger.warn(`[AgentInstance] Execution had failures:\n${failedSteps.join('\n')}`);
    }

    // Satisfaction directive: shape the synthesis tone based on what was
    // actually confirmed rather than solely on the final-reflection verdict.
    // When the reflector reports unsatisfied but skill calls succeeded, the
    // synthesis must still confirm what was accomplished.
    const satisfactionDirective = finalResult.satisfied
      ? 'The request was fully satisfied. Respond confidently and summarise what was accomplished.'
      : confirmedSkillOutcomes.length > 0
        ? 'Some steps succeeded and others did not. Be transparent: confirm what was accomplished ' +
          '(ground your confirmation in the tool-verified outcomes above) and clearly state what ' +
          'remains unresolved. Do not claim the task is fully done if issues remain.'
        : 'The request could not be completed. Explain what was attempted and why it did not ' +
          'succeed. Do not claim the task is done.';

    // Build the grounded execution summary passed to the synthesis LLM.
    const synthResultParts: string[] = [];
    if (confirmedSkillOutcomes.length > 0) {
      synthResultParts.push(`Tool-verified outcomes:\n${confirmedSkillOutcomes.join('\n')}`);
    }
    if (narrationOutcomes.length > 0) {
      synthResultParts.push(`Completed reasoning steps:\n${narrationOutcomes.join('\n')}`);
    }
    if (failedSteps.length > 0) {
      synthResultParts.push(`Failed steps:\n${failedSteps.join('\n')}`);
    }
    if (!finalResult.satisfied && finalResult.unresolvedIssues.length > 0) {
      synthResultParts.push(`Unresolved issues: ${finalResult.unresolvedIssues.join('; ')}`);
    }
    if (finalResult.proposedFollowUps.length > 0) {
      synthResultParts.push(
        `Suggested follow-ups:\n${finalResult.proposedFollowUps.map((f) => `- ${f}`).join('\n')}`,
      );
    }
    const synthResultBlock =
      synthResultParts.length > 0 ? synthResultParts.join('\n\n') : 'No steps were executed.';

    // ── Soul-toned synthesis pass ─────────────────────────────────────────────
    //
    // Grounding strategy — industry best practice "chain-of-confirmation":
    //
    // Small models (e.g. Qwen 14b) are heavily influenced by recency and their
    // own prior token distribution.  If grounding facts are given as a system
    // message appended AFTER the user turn, the model discounts them and
    // re-derives its answer from the user query alone.
    //
    // Solution: Present confirmed tool facts as an ASSISTANT pre-turn — the
    // model has "already said" what it found.  Then a tight user follow-up
    // asks for the report.  The model continues from a grounded assistant state
    // rather than having to fight system rules while answering a user query.
    //
    // Message order:
    //   1. system  — soul prompt (personality, tone)
    //   2. system  — capability envelope (what skills were available)
    //   3. user    — original user request
    //   4. assistant — "Here is what I confirmed via tool calls: [facts]"
    //   5. user    — "Now report what you accomplished concisely."

    const soulSysMsg = contextMessages.find((m) => m.role === 'system');

    // Build the assistant grounding turn from confirmed facts.
    // This text is placed as something the assistant has "already said" so the
    // model token distribution continues from confirmed truth rather than
    // re-deriving from the user question.
    const groundingTurnParts: string[] = [];
    if (confirmedSkillOutcomes.length > 0) {
      groundingTurnParts.push(
        `I ran the following tool calls and received these verified results:\n` +
        confirmedSkillOutcomes.join('\n'),
      );
    }
    if (failedSteps.length > 0) {
      groundingTurnParts.push(
        `The following steps encountered errors:\n` + failedSteps.join('\n'),
      );
    }
    if (narrationOutcomes.length > 0 && confirmedSkillOutcomes.length === 0) {
      groundingTurnParts.push(
        `I completed the following reasoning steps:\n` + narrationOutcomes.join('\n'),
      );
    }
    if (!finalResult.satisfied && finalResult.unresolvedIssues.length > 0) {
      groundingTurnParts.push(`Unresolved: ${finalResult.unresolvedIssues.join('; ')}`);
    }

    const groundingTurn =
      groundingTurnParts.length > 0
        ? groundingTurnParts.join('\n\n')
        : 'I attempted the task but no tool calls produced confirmed results.';

    // Compose the tight reporting instruction for the final user turn.
    const reportInstruction = finalResult.satisfied
      ? `Report what you accomplished. Be concise and specific — quote exact file names, ` +
        `paths, and outcomes from the tool results above. Do not invent or contradict them.`
      : confirmedSkillOutcomes.length > 0
        ? `Some steps succeeded and some did not. Report what you confirmed (quote exact ` +
          `filenames and outcomes from the tool results above) and what still needs attention. ` +
          `Do not say "nothing was found" when the tool results show entries were found.`
        : `The task could not be completed. Explain what was attempted and what failed. ` +
          `Do not claim success.`;

    const synthMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
    if (soulSysMsg) synthMessages.push(soulSysMsg);
    synthMessages.push({ role: 'user', content: userMessage });
    synthMessages.push({ role: 'assistant', content: groundingTurn });
    synthMessages.push({ role: 'user', content: reportInstruction });

    // ── Readable template fallback ──────────────────────────────────────────
    // Used when synthesis fails technically OR is rejected by contradiction
    // guard below.  Produces a human-readable summary directly from facts
    // without relying on the LLM to narrate.
    const buildFallback = (): string => {
      const lines: string[] = [];
      if (confirmedSkillOutcomes.length > 0) {
        // Extract concrete filenames/paths from JSON entries in confirmed output.
        for (const outcome of confirmedSkillOutcomes) {
          // Pull "name" or "path" JSON fields from the output line for a readable summary.
          const nameMatches = [...outcome.matchAll(/"name":"([^"]+)"/g)].map((m) => m[1]);
          const replacedLines = outcome.match(/"replacedLines"/);
          const insertedLines = outcome.match(/"insertedLines":\s*(\d+)/)?.[1];
          if (nameMatches.length > 0) {
            lines.push(`Found: ${nameMatches.join(', ')}`);
          } else if (replacedLines || insertedLines) {
            lines.push(
              `File updated${insertedLines ? ` (${insertedLines} lines inserted)` : ''}.`,
            );
          } else {
            // Fall back to the raw description only (no JSON dump).
            const descMatch = outcome.match(/^\d+\.\s+(.+?)\n/);
            if (descMatch) lines.push(`Completed: ${descMatch[1]}`);
          }
        }
      }
      if (failedSteps.length > 0) {
        for (const f of failedSteps) {
          const descMatch = f.match(/^\d+\.\s+(.+?)\n/);
          const errMatch = f.match(/Error:\s*(.+)$/m);
          lines.push(
            `Could not complete: ${descMatch?.[1] ?? 'step'}` +
              (errMatch ? ` — ${errMatch[1].slice(0, 120)}` : ''),
          );
        }
      }
      return lines.length > 0 ? lines.join('\n') : 'I completed the requested task.';
    };

    // ── Post-synthesis contradiction guard ─────────────────────────────────
    // Small models sometimes produce a response that contradicts confirmed tool
    // output even when given an assistant grounding turn.  Detect the pattern
    // and fall back to the readable template rather than surfacing the lie.
    const negationPattern =
      /\b(no files?( (found|matching|available))?|nothing (was )?found|could not (locate|find)|unable to (locate|find)|not found|no document|no note|no results?|did not find|did not locate|couldn'?t (find|locate)|was unable to (find|locate)|were unable to (find|locate)|no (matching|match|result|content|item)s?( (found|available|located|returned))?)\b/i;

    try {
      throwIfAborted();
      const synthesis = await llmCallFn({ messages: synthMessages });
      const synthText = synthesis.content;

      // Reject synthesis when it negates confirmed tool facts.
      if (confirmedSkillOutcomes.length > 0 && negationPattern.test(synthText)) {
        this.logger.warn(
          `[AgentInstance] Synthesis contradicted confirmed tool output — falling back to template. ` +
            `Synthesis started: "${synthText.slice(0, 120)}"`,
        );
        return buildFallback();
      }

      return synthText;
    } catch (synthErr) {
      this.logger.warn(`[AgentInstance] Soul synthesis pass failed (non-fatal): ${synthErr}`);
      return buildFallback();
    }
  }

  /**
   * Scan `text` for [SKILL:...]{...} patterns and execute any found,
   * returning the text with invocation markers replaced by their outputs.
   * Preserves the original text when no skills are found.
   */
  private async resolveSkillInvocations(
    text: string,
    routingCtx: RoutingContext,
    signal?: AbortSignal,
    /** Step description that owns this invocation — threaded to action resolver for semantic checks. */
    stepDescription?: string,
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
        signal,
        stepDescription,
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
    signal?: AbortSignal,
    /** Owning step description — forwarded to resolveActionName for semantic checks. */
    stepDescription?: string,
  ): Promise<string> {
    const registry = getSkillRegistry();
    // Resolve skill — prefer exact contributor/name keys; handle ambiguity when multiple contributors share the same skill name
    let resolvedKey = skillName;
    let skill = registry.get(resolvedKey);

    if (!skill && !skillName.includes('/')) {
      // multiple contributors may provide the same plain name — check for matches
      const matches = registry.listAll().filter((s) => s.metadata.name === skillName);
      if (matches.length > 1) {
        // Ask the model to clarify which contributor it intended.
        try {
          const options = matches.map((m) => m.metadata.contributor).filter(Boolean);
          const optLines = options.map((o, i) => `${i + 1}. ${o}`).join('\n');
          const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
            { role: 'system', content: `You are a disambiguation assistant. Choose exactly one contributor name from the provided options.` },
            {
              role: 'user',
              content:
                `A plan attempted to invoke the skill "${skillName}" but multiple contributors provide it.\nOptions:\n${optLines}\n\nReply with the exact contributor name or the option number.`,
            },
          ];

          const choice = await routeLLMCall({ messages }, routingCtx, signal);
          const reply = String(choice.content || '').trim();
          let selected: string | undefined;
          // match by exact name (case-insensitive)
          selected = options.find((o) => o.toLowerCase() === reply.toLowerCase());
          if (!selected) {
            const idx = parseInt(reply, 10);
            if (!isNaN(idx) && idx >= 1 && idx <= options.length) selected = options[idx - 1];
          }

          if (selected) {
            resolvedKey = `${selected}/${skillName}`;
            skill = registry.get(resolvedKey);
          } else {
            this.logger.warn(`Disambiguation reply not recognized: ${reply}`);
          }
        } catch (e) {
          this.logger.warn(`Disambiguation LLM call failed: ${e}`);
        }
      }
    }

    if (!skill) {
      // Fallback: try to match by name case-insensitively or by keywords in the
      // description. This helps when the model invents slightly wrong names
      // (e.g. "FileManager" instead of the real "fs-skill").
      const lowerName = skillName.toLowerCase();
      const candidates = registry
        .listAll()
        .filter((s) => {
          const n = s.metadata.name.toLowerCase();
          const d = String(s.metadata.description || '').toLowerCase();
          return n === lowerName || n.includes(lowerName) || d.includes(lowerName);
        });
      if (candidates.length === 1) {
        skill = candidates[0];
        resolvedKey = `${skill.metadata.contributor}/${skill.metadata.name}`;
        this.logger.info(`Auto-mapped fuzzy skill name "${skillName}" → "${skill.metadata.name}"`);
      }
    }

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
      if (parsed && typeof parsed === 'object' && (parsed as any).action) {
        parsedAction = parsed as any;
        if (typeof parsedAction!.action === 'string') {
          const original = parsedAction!.action;
          parsedAction!.action = normalizeActionName(original);
          if (parsedAction!.action !== original) {
            this.logger.debug(
              `Normalized skill action name "${original}" -> "${parsedAction!.action}"`,
            );
          }
        }
      }
    } catch {
      // Not JSON or no action field — use legacy protocol
    }

    if (skill.metadata.requiresCode && skill.metadata.entrypoint && parsedAction?.action) {
      // ── New subprocess protocol (v2) ──
      let actionName = parsedAction.action!; // safe because of guard above
      // resolve against available actions (fuzzy / LLM-assisted matching)
      actionName = await resolveActionName(actionName, skill, routingCtx, signal, stepDescription);

      // Gate: verify the resolved action actually exists in the skill's declared
      // action list.  resolveActionName may return the original (non-matching)
      // name when LLM clarification also fails — catch that here to prevent a
      // futile subprocess call and provide a clear, actionable error message.
      const declaredActions = skill.metadata.actions?.map(a => a.name) ?? [];
      if (declaredActions.length > 0 && !declaredActions.includes(actionName)) {
        const supported = declaredActions.join(', ');
        this.logger.warn(
          `Skill ${skillName} does not expose action "${actionName}". Available: ${supported}`,
        );
        const errMsg = `[Skill ${skillName} error]: Action "${actionName}" is not available. Supported: ${supported}`;
        return originalResponse.replace(fullMatch || '', errMsg);
      }

      this.logger.info(`Invoking skill (v2): ${skillName} action=${actionName}`);

      // Validate params against the action's paramsSchema (lightweight — no AJV dependency).
      const actionDef = skill.metadata.actions?.find((a) => a.name === actionName);
      if (actionDef?.paramsSchema) {
        const validationError = validateParamsSchema(parsedAction.params ?? {}, actionDef.paramsSchema);
        if (validationError) {
          this.logger.warn(`Skill ${skillName}/${actionName} params validation failed: ${validationError}`);
          const errMsg = `[Skill "${skillName}" action="${actionName}" rejected: ${validationError}]`;
          return originalResponse.replace(fullMatch || '', errMsg);
        }
      }

      const result = await registry.invokeSkill(
        this.id,
        skillName,
        actionName,
        parsedAction.params || {},
        { cwd: agentDir(this.id) },
      );

      // If invocation was denied due to tool-call budget, request user approval.
      if (result.metadata && (result.metadata as any).toolLimitReached) {
        const reason = (result.metadata as any).reason || 'Tool-call limit reached';
        this.emit('tool-limit', { skillName, reason });
        const approved = await this.awaitToolCallDecision();
        if (!approved) {
            // User declined — treat as a user cancellation: stop processing
            const msg = 'Request cancelled by user.';
            this.logger.info(`User declined additional tool calls for agent=${this.id}; treating as cancel`);
            this.conversationHistory.push({ id: uuidv4(), role: 'assistant', content: msg, timestamp: new Date() });
            this.emit('message', { role: 'assistant', content: msg });
            // Emit a cancellation event in case UI or other listeners want to react.
            this.emit('cancelled', { reason });
            return msg;
        }
        // User approved — force the invocation (skip budget check but still increment)
        this.logger.info('User approved additional tool calls; forcing invocation');
        const forced = await registry.invokeSkill(
          this.id,
          skillName,
          parsedAction.action,
          parsedAction.params || {},
          { cwd: agentDir(this.id), force: true },
        );
        const skillOutput = forced.success
          ? `[Skill ${skillName} output]: ${JSON.stringify(forced.output)}`
          : `[Skill ${skillName} error]: ${forced.error}`;

        this.conversationHistory.push({
          id: uuidv4(),
          role: 'skill',
          content: skillOutput,
          timestamp: new Date(),
          metadata: { skillName, ...forced.metadata },
        });

        this.emit('message', { role: 'skill', content: skillOutput });

        const followUpMessages = this.conversationHistory.map((m) => ({
          role: m.role === 'skill' ? ('assistant' as const) : (m.role as 'system' | 'user' | 'assistant'),
          content: m.content,
        }));

        const skillCtx: RoutingContext = {
          ...routingCtx,
          skillModel: skill.metadata.llmModel,
        };

        const followUp = await routeLLMCall({ messages: followUpMessages }, skillCtx, signal);
        return followUp.content;
      }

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

      // Notify listeners (renderer) about the skill output so the UI updates live.
      this.emit('message', { role: 'skill', content: skillOutput });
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
      const followUp = await routeLLMCall({ messages: followUpMessages }, skillCtx, signal);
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

      // Notify listeners (renderer) about the skill output so the UI updates live.
      this.emit('message', { role: 'skill', content: skillOutput });
      const followUpMessages = this.conversationHistory.map((m) => ({
        role: m.role === 'skill' ? ('assistant' as const) : (m.role as 'system' | 'user' | 'assistant'),
        content: m.content,
      }));

      const skillCtx: RoutingContext = {
        ...routingCtx,
        skillModel: skill.metadata.llmModel,
      };

      this.logger.debug(`Routing follow-up LLM call (legacy skill): messages=${followUpMessages.length} skillCtx=${JSON.stringify(skillCtx)}`);
      const followUp = await routeLLMCall({ messages: followUpMessages }, skillCtx, signal);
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
      const followUp = await routeLLMCall({ messages: followUpMessages }, skillCtx, signal);

      this.conversationHistory.push({
        id: uuidv4(),
        role: 'skill',
        content: `[Skill ${skillName} output]: ${followUp.content}`,
        timestamp: new Date(),
        metadata: { skillName },
      });

      // Notify listeners (renderer) about the skill output so the UI updates live.
      this.emit('message', { role: 'skill', content: `[Skill ${skillName} output]: ${followUp.content}` });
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
      'Available skills — only use names from this list, never hallucinate a skill name.',
      'Invoke executable skills: [SKILL:<skillName>]{"action":"<action>","params":{}}',
      'Invoke prompt-only skills: [SKILL:<skillName>]{free text input}',
    ];
    for (const skill of enabled) {
      const type = skill.metadata.requiresCode ? '[executable]' : '[prompt-only]';
      lines.push(`- ${skill.metadata.name}: ${skill.metadata.description} ${type}`);
    }
    return lines.join('\n');
  }

  // ─── Conversation Summarization (Gap 2) ──────────────────────────────────

  /**
   * When the estimated token count of non-system conversation turns exceeds
   * `conversationSummarizationThreshold`, compresses the oldest half of those
   * turns into a single `[Conversation Summary]` system message via an LLM call.
   *
   * This prevents unbounded context accumulation across long sessions while
   * preserving the semantic essence of prior exchanges for the reasoning loop.
   */
  private async maybeSummarizeConversation(
    routingCtx: RoutingContext,
    signal?: AbortSignal,
  ): Promise<void> {
    const threshold = this.config.context.conversationSummarizationThreshold;
    if (!threshold || threshold <= 0) return;

    // Collect indices of non-system messages.
    const nonSystemIndices: number[] = [];
    for (let i = 0; i < this.conversationHistory.length; i++) {
      if (this.conversationHistory[i].role !== 'system') {
        nonSystemIndices.push(i);
      }
    }

    // Require at least 4 non-system turns before summarizing.
    if (nonSystemIndices.length < 4) return;

    const estimatedTokens = estimateTokens(
      nonSystemIndices.map((i) => this.conversationHistory[i].content).join(' '),
    );
    if (estimatedTokens <= threshold) return;

    // Summarize the oldest half of non-system turns.
    const halfCount = Math.floor(nonSystemIndices.length / 2);
    const toSummarizeIndices = nonSystemIndices.slice(0, halfCount);
    const toSummarizeMessages = toSummarizeIndices.map((i) => this.conversationHistory[i]);

    // Target word count derived from the token budget (~1.33 tokens/word).
    const targetWords = Math.max(40, Math.floor(this.config.context.summarizationTargetTokens / 1.33));

    try {
      const summResult = await routeLLMCall(
        {
          messages: [
            {
              role: 'system',
              content:
                `You are a concise conversation summarizer. Compress the following conversation ` +
                `excerpt into a factual summary of at most ${targetWords} words. Preserve key ` +
                `decisions, facts, tool outputs, and task context. ` +
                `Output ONLY the summary text — no preamble, no labels.`,
            },
            {
              role: 'user',
              content: toSummarizeMessages
                .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
                .join('\n'),
            },
          ],
        },
        routingCtx,
        signal,
      );

      const summary = summResult.content.trim();
      if (!summary) return;

      // Build the replacement summary message.
      const summaryMsg: ConversationMessage = {
        id: uuidv4(),
        role: 'system',
        content: `[Conversation Summary] ${summary}`,
        timestamp: new Date(),
        metadata: { summarized: true, summarizedCount: toSummarizeIndices.length },
      };

      // Splice: replace summarized turns with the single summary message.
      const removeSet = new Set(toSummarizeIndices);
      const insertAt = toSummarizeIndices[0];
      const newHistory: ConversationMessage[] = [];
      for (let i = 0; i < this.conversationHistory.length; i++) {
        if (i === insertAt) newHistory.push(summaryMsg);
        if (!removeSet.has(i)) newHistory.push(this.conversationHistory[i]);
      }
      this.conversationHistory = newHistory;

      this.logger.info(
        `[AgentInstance] Conversation summarized: ${toSummarizeIndices.length} turns → ` +
          `~${targetWords}-word summary for agent=${this.id}`,
      );
    } catch (err) {
      this.logger.warn(`[AgentInstance] Conversation summarization failed (non-fatal): ${err}`);
    }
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
