/**
 * planner.ts — Plan generation and self-reflection for the reasoning loop.
 *
 * The Planner:
 *  1. Generates a structured step-by-step plan from the LLM given a user query.
 *  2. Performs pre-execution self-reflection passes that may revise the plan
 *     (checking missing steps, invalid tool usage, safety issues, etc.).
 *
 * The Planner is intentionally side-effect-free: it never executes tools or
 * writes files — it only produces text plans.
 */

import * as winston from 'winston';
import { v4 as uuidv4 } from 'uuid';
import { buildPlannerMessages } from './contextBuilder';

// ─── Types ────────────────────────────────────────────────────────────────────

/** A single execution step within a plan. */
export interface PlanStep {
  /** Unique step identifier. */
  id: string;
  /** Human-readable description of what this step should accomplish. */
  description: string;
  /** Optional skill name hint if the step requires a specific skill. */
  skillHint?: string;
  /** Optional description of the expected outcome for this step. */
  expectedOutcome?: string;
}

/** A structured multi-step plan. */
export interface Plan {
  /** The original user query that triggered the plan. */
  originalQuery: string;
  /** Ordered list of execution steps. */
  steps: PlanStep[];
  /**
   * Notes introduced during reflection passes (e.g. "Step 2 was simplified
   * because the file already exists").
   */
  reflectionNotes?: string;
  /** How many reflection passes have been applied to this plan (0 = none). */
  reflectionPassCount: number;
}

/** Minimal LLM call interface injected into the Planner. */
export type LLMCallFn = (params: {
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
}) => Promise<{ content: string }>;

/** Context threaded through planning operations. */
export interface PlannerContext {
  agentId: string;
  /** Recalled memories to surface during planning / reflection (optional). */
  memories?: string[];
  /**
   * SOUL system-prompt text for the agent. When provided the planner uses a
   * clean, properly seeded context rather than forwarding conversation history.
   */
  soulPrompt?: string;
  /**
   * Runtime-reported available skills. The planner injects these verbatim so
   * it cannot hallucinate skill names.
   */
  availableSkills?: Array<{
    name: string;
    description: string;
    requiresCode: boolean;
    prompt?: string;
    usage?: string;
    actions?: Array<{ name: string; purpose: string; examples?: string }>;
  }>;
  /**
   * How many times to retry plan generation with a fresh context before giving
   * up.  Defaults to 2.
   */
  plannerRetries?: number;
}

// ─── Prompts ──────────────────────────────────────────────────────────────────

const PLAN_SYSTEM_PROMPT = `You are a planning assistant. When given a user request, produce a \
clear, ordered, numbered list of concrete steps needed to fulfil it. \
Output ONLY the numbered list — no other text. Do NOT execute any tools or perform any action.
Format: each step on its own line as "<N>. <description>".
Step discipline — apply ALL of the following rules:
- Every step must describe a single, concrete, externally-observable action that produces a \
  verifiable result (e.g. creates a file, fetches data, runs code, calls a service). \
  Do NOT include pure reasoning or decision steps ("Identify", "Determine", "Decide", "Choose", \
  "Figure out") as standalone entries — fold the necessary context directly into the \
  adjacent action step so it is self-contained.
- NEVER use conditional language in any step. No "If X, do Y", "If found …", \
  "If not found …", "else …", "otherwise …", or any branching logic whatsoever. \
  Plans must be deterministic: list only the steps that WILL execute. \
  When the task requires discovering information first (e.g. listing a folder before \
  reading a file), put the discovery step first and leave all later steps abstract but \
  unconditional. The verifier will rewrite the remaining steps with concrete paths \
  once the discovery result is known — the planner must not pre-bake branches.
- Produce the MINIMUM number of steps that satisfy the request. Combine sequential \
  operations into one step where possible.
- Every step description must include the specific file path, target value, or content \
  so the executor needs no further inference. Vague references like "your Documents folder" \
  must be resolved to absolute paths using context from the conversation or memory.
- Do NOT include [SKILL:...] markers. Skill selection is handled automatically at execution \
  time — the planner must not encode tool knowledge into plan steps.
Important: if the context includes lines prefixed with "[Step \"...\" output]:" or "[Tool result for \"...\"]:" those steps have already completed — do NOT include them again. Start the plan from the next unfinished action.`;

const REFLECT_SYSTEM_PROMPT = `You are a critical plan reviewer. Given a numbered execution plan, \
evaluate it for:
  - Missing or out-of-order steps.
  - Duplicate steps: remove any step whose description matches a prior "[Step output]" or \
    "[Tool result]" memory line — the work is already done.
  - Informational-only steps: remove any step that is purely reasoning with no external \
    side-effect (steps beginning with "Identify", "Determine", "Decide", "Choose", "Figure out", \
    or similar). Merge its context into the next action step so that step becomes fully \
    self-contained. A "Identify X" + "Create file using X" pair must collapse to a single \
    step "Create file at <resolved X>".
  - Concreteness: every step must include the specific file path, target value, or content — \
    resolve vague references like "your Documents folder" to absolute paths using conversation \
    context or memory.
  - Minimum steps: combine sequential operations into one step wherever possible.
  - Safety or permission concerns.
  - Do NOT add or require [SKILL:...] markers — skill selection is handled at execution time.

Output the FULL revised plan as a numbered list using exactly the same format as the input.
After the numbered list append a single line starting with "NOTES:" that briefly describes \
what you changed, or "NOTES: No changes." if the plan is already optimal.
Output ONLY the numbered list followed by the NOTES line — no other text.`;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Returns true if an error originates from an AbortController signal being
 * fired.  Handles both the native DOMException shape and the plain Error
 * thrown by our manual `throwIfAborted` guard.
 */
function isAbortError(err: unknown): boolean {
  if (err instanceof Error) {
    if ((err as { name?: string }).name === 'AbortError') return true;
    if (/aborted/i.test(err.message)) return true;
  }
  return false;
}

/**
 * Parse a numbered-list plan text into PlanStep objects.
 *
 * Accepts lines of the form "1. description" or "1) description".
 * A trailing "NOTES: …" line is extracted separately.
 */
export function parsePlanText(text: string): { steps: PlanStep[]; notes?: string } {
  const lines = text.split('\n');
  const steps: PlanStep[] = [];
  const noteLines: string[] = [];
  let inNotes = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.toUpperCase().startsWith('NOTES:')) {
      inNotes = true;
      const after = line.slice(6).trim();
      if (after) noteLines.push(after);
      continue;
    }

    if (inNotes) {
      noteLines.push(line);
      continue;
    }

    // Match "1. description" or "1) description" and optionally extract a [SKILL:name]
    const match = line.match(/^\d+[.)]\s+(.+)$/);
    if (match) {
      let desc = match[1].trim();
      let skillHint: string | undefined;

      // Extract trailing [SKILL:name] if present, optionally followed by a JSON
      // invocation object (e.g. {"action":...}).  We only care about the name.
      const skillMatch = desc.match(/\s*\[SKILL:\s*([^\]\{]+)\]\s*(\{[\s\S]*\})?\s*$/i);
      if (skillMatch) {
        skillHint = skillMatch[1].trim();
        // Remove the entire marker (including any trailing JSON) from description.
        desc = desc.slice(0, skillMatch.index).trim();
      }

      steps.push({ id: uuidv4(), description: desc, skillHint });
    }
  }

  return {
    steps,
    notes: noteLines.length > 0 ? noteLines.join(' ').trim() : undefined,
  };
}

/**
 * Serialise a Plan back to a numbered list string for use in LLM messages.
 *
 * Skill hints are preserved as trailing [SKILL:<name>] markers so that
 * reflection passes do not silently drop skill assignments from plan steps.
 */
export function serialisePlan(plan: Plan): string {
  return plan.steps
    .map((s, i) => {
      const hint = s.skillHint ? ` [SKILL:${s.skillHint}]` : '';
      return `${i + 1}. ${s.description}${hint}`;
    })
    .join('\n');
}

// ─── Planner ─────────────────────────────────────────────────────────────────

export class Planner {
  constructor(
    private readonly llmCall: LLMCallFn,
    private readonly logger: winston.Logger,
  ) {}

  /**
   * Ask the LLM to produce a step-by-step plan for the given query.
   *
   * Each call starts with a *clean* context: only the SOUL prompt, skill list,
   * up to 5 recalled memories, and the user query are sent to the LLM.
   * No prior conversation turns are included, preventing context bleed.
   *
   * On LLM failure the method retries up to `context.plannerRetries` times
   * (default 2) using a fresh clean context on each attempt.
   *
   * @param query   User message / task description.
   * @param context Agent context (id, memories, skills, soul prompt).
   * @deprecated The third `priorMessages` argument is ignored; pass
   *             soulPrompt/availableSkills via PlannerContext instead.
   */
  async generatePlan(
    query: string,
    context: PlannerContext,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _priorMessages?: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  ): Promise<Plan> {
    this.logger.info(`[Planner] Generating plan for agent=${context.agentId}`);

    const maxRetries = context.plannerRetries ?? 2;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        this.logger.warn(
          `[Planner] Retrying plan generation (attempt ${attempt + 1}/${maxRetries + 1}) ` +
            `for agent=${context.agentId} after error: ${lastError}`,
        );
      }

      // Build a clean, history-free context for each attempt.
      const messages = buildPlannerMessages({
        soulPrompt: context.soulPrompt ?? '',
        memories: context.memories ?? [],
        skills: context.availableSkills ?? [],
        userQuery: query,
      });

      // Prepend the planner system prompt before the soul (or as the first msg
      // when no soul is present).
      messages.unshift({ role: 'system', content: PLAN_SYSTEM_PROMPT });

      try {
        const result = await this.llmCall({ messages });
        const { steps, notes } = parsePlanText(result.content);

        const plan: Plan = {
          originalQuery: query,
          steps: steps.length > 0 ? steps : [{ id: uuidv4(), description: result.content.trim() }],
          reflectionNotes: notes,
          reflectionPassCount: 0,
        };

        this.logger.info(
          `[Planner] Plan generated: ${plan.steps.length} step(s) for agent=${context.agentId}`,
        );
        this.logger.debug(`[Planner] Steps: ${JSON.stringify(plan.steps)}`);

        return plan;
      } catch (err) {
        // Abort errors must not be retried — propagate immediately so the
        // calling reasoning loop terminates without any further LLM calls.
        if (isAbortError(err)) throw err;
        lastError = err;
        this.logger.warn(
          `[Planner] Plan generation attempt ${attempt + 1} failed: ${err}`,
        );
      }
    }

    this.logger.error(
      `[Planner] All ${maxRetries + 1} plan generation attempts failed for agent=${context.agentId}`,
    );
    throw lastError;
  }

  /**
   * Perform one self-reflection pass over a plan.
   *
   * Sends the plan to the LLM for critical review and returns the (possibly
   * revised) plan.  **Idempotent and side-effect-free** — never executes tools
   * or writes files.
   *
   * @param plan       The plan to reflect on.
   * @param context    Agent context.
   * @param passNumber 1-based pass number (for logging).
   */
  async reflectPlan(plan: Plan, context: PlannerContext, passNumber: number): Promise<Plan> {
    this.logger.info(
      `[Planner] Starting reflection pass #${passNumber} for agent=${context.agentId}`,
    );

    const planText = serialisePlan(plan);

    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: REFLECT_SYSTEM_PROMPT },
    ];

    if (context.memories && context.memories.length > 0) {
      messages.push({
        role: 'system',
        content: `Additional context from memory:\n${context.memories.join('\n')}`,
      });
    }

    messages.push({
      role: 'user',
      content: `Original task: ${plan.originalQuery}\n\nCurrent plan:\n${planText}`,
    });

    const result = await this.llmCall({ messages });
    const { steps: revisedSteps, notes } = parsePlanText(result.content);

    // Prefer revised steps if the LLM returned a parseable list; keep original otherwise.
    const finalSteps = revisedSteps.length > 0 ? revisedSteps : plan.steps;

    const revised: Plan = {
      ...plan,
      steps: finalSteps,
      reflectionNotes: notes ? `[Pass ${passNumber}] ${notes}` : plan.reflectionNotes,
      reflectionPassCount: passNumber,
    };

    const changed =
      finalSteps.length !== plan.steps.length ||
      finalSteps.some((s, i) => s.description !== plan.steps[i]?.description);

    this.logger.info(
      `[Planner] Reflection pass #${passNumber} complete: ` +
        `${changed ? 'plan revised' : 'no changes'}, ` +
        `steps=${revised.steps.length}, notes="${revised.reflectionNotes ?? ''}"`,
    );

    return revised;
  }
}
