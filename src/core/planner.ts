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
}

// ─── Prompts ──────────────────────────────────────────────────────────────────

const PLAN_SYSTEM_PROMPT = `You are a planning assistant. When given a user request, produce a \
clear, ordered, numbered list of steps needed to fulfil it. Each step must be on its own line \
in the format:
  <N>. <description>
Where <N> is the step number. Output ONLY the numbered list — no other text.
Do NOT execute any tools or perform any action.`;

const REFLECT_SYSTEM_PROMPT = `You are a critical plan reviewer. Given a numbered execution plan, \
evaluate it for:
  - Missing or out-of-order steps
  - Incorrect or unavailable tool/skill usage
  - Invalid file paths or environment assumptions
  - Safety or permission concerns
  - Opportunities to simplify or merge steps
  - Whether memory recall would benefit the task

Output the FULL revised plan as a numbered list using exactly the same format as the input.
After the numbered list append a single line starting with "NOTES:" that briefly describes \
what you changed, or "NOTES: No changes." if the plan is already optimal.
Output ONLY the numbered list followed by the NOTES line — no other text.`;

// ─── Helpers ─────────────────────────────────────────────────────────────────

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

    // Match "1. description" or "1) description"
    const match = line.match(/^\d+[.)]\s+(.+)$/);
    if (match) {
      steps.push({ id: uuidv4(), description: match[1].trim() });
    }
  }

  return {
    steps,
    notes: noteLines.length > 0 ? noteLines.join(' ').trim() : undefined,
  };
}

/**
 * Serialise a Plan back to a numbered list string for use in LLM messages.
 */
export function serialisePlan(plan: Plan): string {
  return plan.steps.map((s, i) => `${i + 1}. ${s.description}`).join('\n');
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
   * @param query         User message / task description.
   * @param context       Agent context (id, optional memories).
   * @param priorMessages Prior conversation messages for context.
   */
  async generatePlan(
    query: string,
    context: PlannerContext,
    priorMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [],
  ): Promise<Plan> {
    this.logger.info(`[Planner] Generating plan for agent=${context.agentId}`);

    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: PLAN_SYSTEM_PROMPT },
    ];

    if (context.memories && context.memories.length > 0) {
      messages.push({
        role: 'system',
        content: `Relevant memories:\n${context.memories.join('\n')}`,
      });
    }

    messages.push(...priorMessages);
    messages.push({
      role: 'user',
      content: `Produce a step-by-step plan for the following task:\n${query}`,
    });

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
