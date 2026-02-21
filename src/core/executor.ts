/**
 * executor.ts — Step execution and post-step verification for the reasoning loop.
 *
 * The Executor:
 *  1. Executes a single plan step by asking the LLM to carry it out.
 *  2. Verifies the result post-step to decide whether to retry, revise the plan,
 *     or save a memory.
 *  3. Performs a final reflection over the complete execution history.
 */

import * as winston from 'winston';
import { Plan, PlanStep, LLMCallFn, parsePlanText } from './planner';

// ─── Types ────────────────────────────────────────────────────────────────────

/** The outcome of executing a single plan step. */
export interface StepResult {
  stepId: string;
  stepDescription: string;
  success: boolean;
  output?: string;
  error?: string;
  warnings?: string[];
  rawOutput?: string;
}

/**
 * The outcome of a post-step verification pass.
 *
 * - `shouldRetry`        → Re-execute the same step.
 * - `needsPlanRevision`  → The remaining steps need to be regenerated.
 * - `revisedPlan`        → Provided when `needsPlanRevision` is true.
 * - `saveMemory`         → If present the agent should persist this information.
 * - `notes`              → Human-readable explanation.
 */
export interface VerificationResult {
  shouldRetry: boolean;
  needsPlanRevision: boolean;
  revisedPlan?: Plan;
  saveMemory?: { content: string; tags: string[] };
  notes?: string;
}

/** Final reflection result returned before the agent sends its response. */
export interface FinalReflectionResult {
  satisfied: boolean;
  unresolvedIssues: string[];
  proposedFollowUps: string[];
  saveMemory?: { content: string; tags: string[] };
  notes?: string;
}

/** Context threaded through execution operations. */
export interface ExecutionContext {
  agentId: string;
  /** Full conversation history for LLM context. */
  conversationMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
}

// ─── Prompts ─────────────────────────────────────────────────────────────────

const STEP_SYSTEM_PROMPT = `You are an execution assistant. Execute ONLY the single step you are \
given. If a skill invocation is required, emit the skill marker as instructed. After completing \
the step, provide a concise summary of what was done.`;

const VERIFY_SYSTEM_PROMPT = `You are a verification assistant. Given a plan step and its result, \
determine whether it succeeded. Respond with ONLY a JSON object — no surrounding text:
{
  "success": boolean,
  "shouldRetry": boolean,
  "needsPlanRevision": boolean,
  "revisedPlanText": string | null,
  "saveMemory": { "content": string, "tags": string[] } | null,
  "notes": string
}
Rules:
- shouldRetry=true when the step failed but a retry has a reasonable chance of success.
- needsPlanRevision=true when failure requires replanning the remaining steps.
- Do NOT set both shouldRetry and needsPlanRevision to true simultaneously.
- revisedPlanText: a numbered list of updated remaining steps, or null.
- saveMemory: only if the result contains important factual information worth remembering.
- notes: brief explanation of your decision.`;

const FINAL_REFLECT_SYSTEM_PROMPT = `You are a final review assistant. Given the original user \
request and the full execution history, verify whether the request was fully satisfied. \
Respond with ONLY a JSON object — no surrounding text:
{
  "satisfied": boolean,
  "unresolvedIssues": string[],
  "proposedFollowUps": string[],
  "saveMemory": { "content": string, "tags": string[] } | null,
  "notes": string
}`;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function tryParseJSON<T>(text: string): T | null {
  try {
    const cleaned = text
      .replace(/^```(?:json)?[\r\n]*/i, '')
      .replace(/[\r\n]*```\s*$/, '')
      .trim();
    return JSON.parse(cleaned) as T;
  } catch {
    return null;
  }
}

// ─── Executor ────────────────────────────────────────────────────────────────

export class Executor {
  constructor(
    private readonly llmCall: LLMCallFn,
    private readonly logger: winston.Logger,
  ) {}

  /**
   * Execute a single plan step.
   *
   * The raw LLM output is returned in `rawOutput` so the calling layer
   * (agentInstance) can detect and dispatch any skill invocations embedded
   * in the response.
   */
  async executeStep(step: PlanStep, context: ExecutionContext): Promise<StepResult> {
    this.logger.info(
      `[Executor] Executing step "${step.description}" (id=${step.id}) ` +
        `for agent=${context.agentId}`,
    );

    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: STEP_SYSTEM_PROMPT },
      ...context.conversationMessages,
      {
        role: 'user',
        content:
          `Execute the following plan step:\n${step.description}` +
          (step.expectedOutcome ? `\nExpected outcome: ${step.expectedOutcome}` : ''),
      },
    ];

    try {
      const result = await this.llmCall({ messages });
      const output = result.content.trim();

      this.logger.info(
        `[Executor] Step "${step.description}" succeeded for agent=${context.agentId}`,
      );
      this.logger.debug(`[Executor] Output (first 200 chars): ${output.slice(0, 200)}`);

      return {
        stepId: step.id,
        stepDescription: step.description,
        success: true,
        output,
        rawOutput: result.content,
      };
    } catch (err) {
      const errorMsg = String(err);
      this.logger.error(
        `[Executor] Step "${step.description}" failed for agent=${context.agentId}: ${errorMsg}`,
      );
      return {
        stepId: step.id,
        stepDescription: step.description,
        success: false,
        error: errorMsg,
      };
    }
  }

  /**
   * Verify the result of a completed step.
   *
   * Asks the LLM whether the step succeeded and whether any corrective action
   * is needed.  Parses the structured JSON response and returns a
   * `VerificationResult`.
   *
   * @param stepResult  The result to verify.
   * @param plan        The full plan (for plan-revision context).
   * @param context     Execution context.
   * @param attempt     1-based retry attempt (for logging).
   */
  async verifyStep(
    stepResult: StepResult,
    plan: Plan,
    context: ExecutionContext,
    attempt: number,
  ): Promise<VerificationResult> {
    this.logger.info(
      `[Executor] Verifying step "${stepResult.stepDescription}" ` +
        `attempt=${attempt} for agent=${context.agentId}`,
    );

    const statusLine = stepResult.success
      ? `Result: ${stepResult.output ?? '(no output)'}`
      : `Error: ${stepResult.error ?? '(unknown error)'}`;

    const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: VERIFY_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          `Original task: ${plan.originalQuery}`,
          `Step: ${stepResult.stepDescription}`,
          statusLine,
          stepResult.warnings?.length ? `Warnings: ${stepResult.warnings.join('; ')}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      },
    ];

    let raw = '';
    try {
      const result = await this.llmCall({ messages: msgs });
      raw = result.content;
    } catch (err) {
      this.logger.warn(`[Executor] Verification LLM call failed (non-fatal): ${err}`);
      return {
        shouldRetry: false,
        needsPlanRevision: false,
        notes: `Verification skipped — LLM error: ${err}`,
      };
    }

    interface VerifyResponse {
      shouldRetry?: boolean;
      needsPlanRevision?: boolean;
      revisedPlanText?: string | null;
      saveMemory?: { content: string; tags: string[] } | null;
      notes?: string;
    }

    const parsed = tryParseJSON<VerifyResponse>(raw);

    if (!parsed) {
      this.logger.warn(
        `[Executor] Could not parse verification response; treating step as OK. ` +
          `Raw: ${raw.slice(0, 200)}`,
      );
      return {
        shouldRetry: false,
        needsPlanRevision: false,
        notes: 'Verification response unparseable — continuing.',
      };
    }

    let revisedPlan: Plan | undefined;
    if (parsed.needsPlanRevision && parsed.revisedPlanText) {
      const { steps } = parsePlanText(parsed.revisedPlanText);
      if (steps.length > 0) {
        revisedPlan = { ...plan, steps };
        this.logger.info(
          `[Executor] Plan revision received: ${steps.length} step(s) for agent=${context.agentId}`,
        );
      }
    }

    const out: VerificationResult = {
      shouldRetry: parsed.shouldRetry ?? false,
      needsPlanRevision: parsed.needsPlanRevision ?? false,
      revisedPlan,
      saveMemory: parsed.saveMemory ?? undefined,
      notes: parsed.notes,
    };

    this.logger.info(
      `[Executor] Verification result: shouldRetry=${out.shouldRetry}, ` +
        `needsPlanRevision=${out.needsPlanRevision}, notes="${out.notes ?? ''}"`,
    );

    return out;
  }

  /**
   * Perform a final reflection over the entire completed execution.
   *
   * Called after all plan steps have been executed. Asks the LLM whether the
   * original request was fully satisfied, surfaces unresolved issues, and
   * recommends follow-ups.
   */
  async finalReflect(
    plan: Plan,
    executionHistory: StepResult[],
    context: ExecutionContext,
  ): Promise<FinalReflectionResult> {
    this.logger.info(`[Executor] Final reflection for agent=${context.agentId}`);

    const historyText = executionHistory
      .map(
        (s, i) =>
          `Step ${i + 1}: ${s.stepDescription}\n` +
          (s.success
            ? `Result: ${s.output ?? '(no output)'}`
            : `Error: ${s.error ?? '(unknown)'}`),
      )
      .join('\n\n');

    const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: FINAL_REFLECT_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `Original request: ${plan.originalQuery}\n\nExecution history:\n${historyText}`,
      },
    ];

    let raw = '';
    try {
      const result = await this.llmCall({ messages: msgs });
      raw = result.content;
    } catch (err) {
      this.logger.warn(`[Executor] Final reflection LLM call failed (non-fatal): ${err}`);
      return {
        satisfied: true,
        unresolvedIssues: [],
        proposedFollowUps: [],
        notes: `Final reflection skipped — LLM error: ${err}`,
      };
    }

    interface FinalReflectResponse {
      satisfied?: boolean;
      unresolvedIssues?: string[];
      proposedFollowUps?: string[];
      saveMemory?: { content: string; tags: string[] } | null;
      notes?: string;
    }

    const parsed = tryParseJSON<FinalReflectResponse>(raw);

    if (!parsed) {
      this.logger.warn(
        `[Executor] Could not parse final reflection response. Raw: ${raw.slice(0, 200)}`,
      );
      return {
        satisfied: true,
        unresolvedIssues: [],
        proposedFollowUps: [],
        notes: 'Final reflection response unparseable.',
      };
    }

    const out: FinalReflectionResult = {
      satisfied: parsed.satisfied ?? true,
      unresolvedIssues: parsed.unresolvedIssues ?? [],
      proposedFollowUps: parsed.proposedFollowUps ?? [],
      saveMemory: parsed.saveMemory ?? undefined,
      notes: parsed.notes,
    };

    this.logger.info(
      `[Executor] Final reflection: satisfied=${out.satisfied}, ` +
        `unresolvedIssues=${out.unresolvedIssues.length}, ` +
        `proposedFollowUps=${out.proposedFollowUps.length}, notes="${out.notes ?? ''}"`,
    );

    return out;
  }
}
