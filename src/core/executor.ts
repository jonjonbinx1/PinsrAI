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
import { buildExecutorMessages, normalizeToolOutput, repairReflectionJSON } from './contextBuilder';
import { getSystemLogger } from './logging';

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

/**
 * Result of a post-step plan-adaptation call.
 *
 * Separate from verification: adaptation answers "given what we just learned
 * from this tool result, what should the remaining plan steps actually be?"
 * while verification answers "did the step succeed / should we retry?".
 */
export interface AdaptationResult {
  /** Whether the remaining steps were meaningfully changed. */
  adapted: boolean;
  /** Rewritten remaining steps (may be the original list if no changes needed). */
  remainingSteps: import('./planner').PlanStep[];
  /** One-line reasoning summary for logging. */
  reasoning: string;
}

/**
 * Result of the inter-step ReAct reasoning node.
 *
 * This is the "Think" step in the Reason + Act loop. Called after every confirmed
 * skill output, it explicitly checks intent satisfaction (loop stop condition)
 * and derives concrete grounded next steps from the actual tool result.
 *
 * Covers loop steps:
 *   2.3 Reason on the outcome of the action
 *   2.4 Determine the next step based on the reasoning
 *   2.5 Align the next step with the user’s original intent
 *   2.6 Adjust the high-level plan if necessary
 *   2.7 Check stop condition
 */
export interface StepReasoningResult {
  /** True when ALL aspects of the original user request are confirmed complete by tool calls. */
  intentSatisfied: boolean;
  /** One-line explanation of the assessment for logging. */
  reasoning: string;
  /** Summary of what actual tool calls have confirmed so far (not narration). */
  accomplishedSummary: string;
  /** Concrete, grounded next steps. Empty when intentSatisfied=true. */
  nextSteps: import('./planner').PlanStep[];
}

/**
 * Result of a root-cause failure diagnosis.
 *
 * Produced by `Executor.diagnoseFailure()` and consumed by the retry loop
 * in `agentInstance` to select the right recovery strategy before attempting
 * a retry or triggering a plan revision.
 */
export interface FailureDiagnosis {
  /**
   * Broad error category:
   *  - `transient`         → rate-limit, network timeout, intermittent API error — retry after backoff
   *  - `semantic`          → wrong action name / missing params — requires plan revision, not retry
   *  - `permission`        → access denied, auth failure — surface to user
   *  - `resource_missing`  → file/endpoint absent — a prerequisite step likely failed
   *  - `unknown`           → unclassified
   */
  errorCategory: 'transient' | 'semantic' | 'permission' | 'resource_missing' | 'unknown';
  /** One-sentence root cause description. */
  rootCause: string;
  /** Whether a retry (with a corrected approach) has a meaningful chance of success. */
  canRetry: boolean;
  /** Concrete suggestion for how the retry should differ from the failed attempt. */
  suggestedFix: string;
  /** True when the remaining plan steps are structurally incompatible with this error. */
  needsPlanRevision: boolean;
}

/** Final reflection result returned before the agent sends its response. */
export interface FinalReflectionResult {
  satisfied: boolean;
  unresolvedIssues: string[];
  proposedFollowUps: string[];
  saveMemory?: { content: string; tags: string[] };
  notes?: string;
  /** Raw final-reflection text when structured parsing failed. */
  rawReflection?: string;
  /** True when the LLM output could not be parsed as JSON. */
  parseFailed?: boolean;
}

/** Context threaded through execution operations. */
export interface ExecutionContext {
  agentId: string;
  /** Recent conversation messages (windowed by contextBuilder). */
  conversationMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  /**
   * Description of the most recent tool / skill call (one line).
   * Injected into step-execution context as a single assistant turn.
   */
  lastToolCall?: string;
  /**
   * Normalised output from the most recent tool / skill call.
   * Injected into step-execution context as a single system turn.
   */
  lastToolResult?: string;
  /**
   * Max non-system messages to include in each executor step call.
   * Drives `buildExecutorMessages`. Falls back to DEFAULT_EXECUTOR_WINDOW (6).
   */
  windowSize?: number;
  /**
   * Max characters for the injected last-tool-result before truncation.
   * Falls back to DEFAULT_MAX_TOOL_OUTPUT_CHARS (800).
   */
  maxToolOutputChars?: number;
  /** Optional skill-info string injected at start of every execution step. */
  skillInfo?: string;
  /**
   * Estimated token budget for the assembled executor context window.
   * When set, oldest non-system messages are trimmed until the context fits.
   * Drives the token-budget pass in buildExecutorMessages (Gap 1).
   */
  contextTokenBudget?: number;
  /**
   * Available runtime skills for dynamic skill selection.
   * When provided and the step carries no explicit `skillHint`, the executor
   * asks the LLM to choose the best skill and action before executing,
   * fully decoupling skill knowledge from the planner.
   */
  availableSkills?: Array<{
    name: string;
    description: string;
    actions?: Array<{ name: string; purpose: string }>;
  }>;
  /**
   * The original user query that triggered this execution plan.
   * Threaded into skill-selection prompts to anchor decisions to user intent.
   */
  originalQuery?: string;
  /**
   * Max phantom-retry attempts when a skill was dynamically selected but the
   * LLM emitted prose instead of a [SKILL:...]{...} marker.  Defaults to 2.
   */
  maxSkillRetries?: number;
}

// ─── Prompts ─────────────────────────────────────────────────────────────────

const STEP_SYSTEM_PROMPT = `You are an execution assistant. Execute ONLY the single step you are \
given. Never invent or hallucinate skill names; use a skill invocation marker \
only if the step description already includes a hint or you are explicitly \
instructed to use a specific skill. If no such hint is present, complete the \
action in natural language without outputting any [SKILL:...] markers. **However, if the step description itself mentions an external operation such as creating, writing, saving, or editing a file/folder/document, you MUST still emit a [SKILL:] invocation — treat the description as a hint.** When a \
skill hint is provided, use that exact name and do NOT substitute or guess. If \
you cannot complete the step without a skill, explain this briefly instead of \
outputting a fictitious invocation. \
When the step description lists available actions for a skill, you MUST choose from \
that exact list — never invent, guess, or assume an action exists. If no listed \
action can accomplish the step, state this clearly instead of fabricating an invocation. \
If a skill invocation is required, emit the invocation marker on its own line in one of \
these forms — executable: [SKILL:<skillName>]{"action":"<action>","params":{}} or \
prompt-only: [SKILL:<skillName>]{free text input}. Include ALL required parameters \
in the params object — omitting required fields will cause the invocation to be rejected. \
CRITICAL — do NOT narrate or describe a skill invocation in prose. Do NOT write markdown \
explaining what you are about to do, what steps you will take, or asking for confirmation. \
The [SKILL:...]{...} marker must appear literally in your output — describing it in words \
is not equivalent and will be treated as a failure to invoke the skill. \
Param extraction: when building the params object, extract ALL path, filename, content, and \
target values directly from the step description — never leave a required parameter empty or \
omit it. If the step description mentions a concrete file path (e.g. "C:\\Users\\johnb\\Documents\\notes.md") \
use that exact value as the "path" parameter. An invocation with a missing required param will \
be rejected immediately without being executed. \
Action category rules: never substitute an action from a different category by analogy. Do not \
use "createDirectory" when the step requires creating a FILE. Do not use "createFile" when the \
step requires writing content into an existing file. Only use the exact action name that \
matches the step\'s intent as listed in the available actions for that skill. \
Conditional-step handling: if the step description contains language like "if found", \
"if X exists", "else create", "if a file is found", "otherwise", or similar conditional \
phrases, you MUST inspect the previous tool result already in context and evaluate the \
condition from that result. Execute ONLY the branch that matches the actual result. \
NEVER execute a fallback or "else" branch when the primary condition was satisfied by a \
prior tool result. The [Skill ... output] already in context is authoritative — do NOT \
contradict it. If the prior result showed files exist, skip any "create summary/placeholder" \
fallback step entirely and only act on the files that were found. \
After the marker (or after completing a non-skill step), provide a concise one-line summary \
of what was done.`;

const VERIFY_SYSTEM_PROMPT = `You are a verification assistant. Given a plan step and its result, \
determine whether it succeeded and whether the REMAINING plan steps are still correct. \
Respond with ONLY a JSON object — no surrounding text:
{
  "success": boolean,
  "shouldRetry": boolean,
  "needsPlanRevision": boolean,
  "revisedPlanText": string | null,
  "saveMemory": { "content": string, "tags": string[] } | null,
  "notes": string
}
Core rules:
- shouldRetry=true ONLY when the step FAILED due to a transient error and a retry has a \
  reasonable chance of success.
- Do NOT set both shouldRetry and needsPlanRevision to true simultaneously.
- revisedPlanText: a numbered list of ONLY the remaining (not-yet-executed) steps, or null.
- saveMemory: only if the result contains important factual information worth remembering.
- notes: brief explanation of your decision.
Discovery-step rule (CRITICAL — always check this first):
- When the completed step listed a directory, searched for files, or ran a query, AND the \
  result contains concrete file names, paths, or data records, you MUST set \
  needsPlanRevision=true and provide a revisedPlanText that replaces ALL remaining steps \
  with concrete, unconditional steps referencing the EXACT paths or names returned. \
  Do not use placeholders — embed the actual file path from the result. \
  Example: if listDirectory returned "christmas_gifts.md" and the next step was \
  "If a file is found, read it", replace it with "Read C:\\Users\\...\\christmas_gifts.md \
  and report its first # heading as the title".
- If the listing returned ZERO entries and the next step relied on finding something, \
  replace remaining steps with a single step to inform the user nothing was found.
Conditional-step rule:
- If ANY remaining plan step contains conditional language ("if", "else", "otherwise", \
  "if found", "if not found", "if a file"), you MUST set needsPlanRevision=true and \
  rewrite those steps as concrete, unconditional instructions using the actual results \
  already in hand. Conditional steps must never reach the executor.
Read-only / check operations:
- Steps that list, check, stat, read, or query ALWAYS succeed when they return any result \
  — including an empty list or "not found". An empty result IS the definitive answer.
- NEVER set shouldRetry=true solely because a directory was empty or a file did not exist.
- Only set needsPlanRevision=true when REMAINING steps are incompatible with the result.
Error classification:
- Transient (retriable): network timeouts, rate limits, intermittent failures.
- Semantic (NEVER retriable): unknown action, missing param, validation failure, \
  permission denied. Set shouldRetry=false and needsPlanRevision=true instead.`;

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

/**
 * Prompt for the post-step plan-adaptation call.
 *
 * This call runs AFTER any step that produced confirmed skill output.  Its
 * sole job is to rewrite remaining plan steps so they reference the EXACT
 * facts returned by the tool rather than vague placeholders or outdated guesses.
 *
 * It is intentionally separate from verification.  Verification decides
 * success/retry.  Adaptation decides what to do NEXT given what was learned.
 */
const ADAPT_PLAN_PROMPT = `You are a plan-adaptation assistant. A plan step has just executed \
and produced a confirmed tool result. Your ONLY job is to rewrite the remaining plan steps \
so they are concrete, unconditional, and fully grounded in the tool result just received. \
Respond with ONLY a JSON object — no surrounding text:
{
  "adapted": boolean,
  "remainingSteps": string[],
  "reasoning": string
}
Rules:
- adapted=true when you change any step; false when the existing steps are already correct.
- remainingSteps: an ordered array of plain-text step descriptions for the steps that \
  have NOT yet been executed. Each element is a single concrete instruction. \
  If no steps remain, return an empty array.
- Embed EXACT file paths, names, headings, and values from the tool result directly into \
  the step descriptions — never use placeholders like "<file>" or "the found file".
- Remove any step that is already satisfied by the tool result (e.g. a "check if file exists" \
  step after a listing already confirmed the file).
- Remove ALL conditional language ("if found", "if exists", "else", "otherwise"). \
  The tool result is the ground truth — choose the correct branch and discard the rest.
- If the tool result fully satisfies the original user query with no further action required, \
  return remainingSteps=[] and adapted=true.
- reasoning: one concise sentence explaining what you changed and why.
- Return the original remaining steps unchanged (adapted=false) ONLY when they are already \
  concrete, unconditional, and perfectly grounded in the result.`;

/**
 * Prompt for the inter-step ReAct "Think" node (reasonOnStepResult).
 *
 * This is the heart of the Reason + Act loop. After every confirmed tool result
 * it determines:
 *   - Whether the user’s complete intent is satisfied (stop condition)
 *   - What concrete next steps are required given the actual result
 *
 * Critical rule that addresses the find-then-edit failure mode:
 * A locate/stat/list result alone NEVER satisfies a request that includes
 * editing, appending, or writing. The write must also be confirmed.
 */
const INTER_STEP_REASONING_PROMPT = `You are the reasoning node (Thought step) in a \
ReAct (Reason + Act) agentic loop. A plan step **may** have just completed with a \
confirmed tool result, or this call may be invoked before any actions have been \
taken. Your job: assess whether the user’s COMPLETE intent is satisfied, then \
derive the minimum concrete next steps needed. When no prior step has run, the \
"Step just confirmed" field in the context will be empty; in that case your \
primary task is to propose the first action to kick off the process. \
Respond with ONLY a JSON object — no surrounding text:
{
  "intentSatisfied": boolean,
  "reasoning": string,
  "accomplishedSummary": string,
  "nextSteps": string[]
}
INTENT SATISFACTION — set intentSatisfied=true ONLY when ALL of the following hold:
- Every distinct operation in the user’s request (find AND edit, find AND add, \
  create AND populate, rename, delete, etc.) has been CONFIRMED by a \
  [Skill ... output] line in the execution history.
- A stat/list/locate result ALONE never satisfies a request that includes editing, \
  adding, writing, or appending. The write/edit action must also appear in confirmed \
  skill output before intentSatisfied can be true.
- Read the original user request word-by-word. If any action verb (add, fix, create, \
  rename, delete, append, write, update, insert) has not been confirmed by a skill \
  call result, intentSatisfied=false.
NEXT STEPS — return nextSteps=[] only when intentSatisfied=true.
- Each step MUST embed the EXACT file path from prior [Skill ... output] JSON \
  (“realpath” or “path” field). Never write placeholders like “<path>” or “the file”.
- If a file was located/confirmed but not yet edited: the FIRST next step MUST be \
  the write/append/insert using the exact confirmed path and the exact content \
  from the user’s request.
- Specify the editor-skill action explicitly: appendContent, insertContent, \
  replaceRange, or applyPatch.
- Remove any step already confirmed as done. No conditional language.
- Return the minimum set of steps — do not over-specify.
reasoning: one sentence explaining the assessment.
accomplishedSummary: one sentence listing only what confirmed skill calls achieved.`;

/**
 * Prompt for the failure-diagnosis sub-call.
 *
 * Called whenever a plan step fails before the retry/verification loop runs.
 * Its sole job is to classify the error, identify the root cause, and produce
 * a concrete corrective suggestion so the retry can succeed rather than
 * repeating the same mistake.
 */
const DIAGNOSE_FAILURE_PROMPT = `You are a failure-diagnosis assistant inside an AI agent loop. \
A plan step just failed. Perform root-cause analysis and recommend a precise recovery strategy. \
Respond with ONLY a JSON object — no surrounding text:
{
  "errorCategory": "transient" | "semantic" | "permission" | "resource_missing" | "unknown",
  "rootCause": string,
  "canRetry": boolean,
  "suggestedFix": string,
  "needsPlanRevision": boolean
}
Error categories:
- transient: rate limit, network timeout, temporary API failure — set canRetry=true.
- semantic: wrong action name, missing/invalid params, unsupported operation — \
  set canRetry=false, needsPlanRevision=true.
- permission: access denied, forbidden, auth failure — set canRetry=false.
- resource_missing: file not found, endpoint absent, dependency missing — \
  assess whether a prior step should have created the resource.
- unknown: unclassified — canRetry=true for minor errors, false for severe ones.
Classification rules (apply in order, first match wins):
- "unknown action" | "not a valid action" | "Supported:" | "missing required param" \
  | "params validation failed" | "rejected" → semantic
- "timeout" | "ECONNRESET" | "rate limit" | "429" | "503" → transient
- "ENOENT" | "not found" | "no such file" | "does not exist" → resource_missing
- "permission denied" | "EACCES" | "forbidden" | "403" | "401" → permission
Rules:
- suggestedFix: a CONCRETE, actionable sentence — not "try again".
  For semantic: specify the correct action name or the missing parameter.
  For transient: state the backoff delay (e.g. "Retry after 1 s back-off").
  For resource_missing: identify which earlier step should have created the resource.
- rootCause: one sentence identifying the exact cause without restating the error.
- needsPlanRevision=true ONLY when the current remaining steps are structurally \
  incompatible with recovery from this error.`;

/**
 * Default maximum phantom-retry attempts per step when dynamic skill
 * selection is active and the executor LLM emits prose instead of a
 * [SKILL:...]{...} marker.
 */
const MAX_SKILL_RETRIES = 2;

/**
 * Prompt for the lightweight skill-routing sub-call inside executeStep.
 * Given the step description, available skills + actions, and optional prior
 * failure context, the LLM returns a JSON { skill, action, reasoning } object.
 */
const SKILL_SELECT_SYSTEM_PROMPT = `You are a skill routing assistant. \
Given a single task step and a list of available runtime skills, decide which \
skill and action should be invoked to complete it. \
Respond with ONLY a JSON object — no surrounding text:
{
  "skill": string | null,
  "action": string | null,
  "reasoning": string
}
Rules:
- Return skill=null and action=null when the step requires no external side-effect \
  (pure reasoning, language generation, or formatting with no file/service/code side-effect).
- Only choose skills and actions explicitly listed below — never invent names.
- Pick the action whose stated purpose best matches what the step needs to do. \
  Never cross operation categories: file-write ≠ directory-create, append ≠ read, etc.
- When a previous failure is provided, choose a DIFFERENT skill or action; \
  return null if no suitable alternative exists.
- reasoning: one concise sentence explaining the choice.`;

/** Selection returned by the dynamic skill-routing sub-call inside executeStep. */
interface SkillSelection {
  skill: string | null;
  action: string | null;
  reasoning: string;
}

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
   * Ask the LLM to pick the best skill and action for a single plan step.
   *
   * Returns `{ skill: null, action: null }` when no skill is needed (pure
   * reasoning / language generation) or when the LLM response cannot be
   * parsed.  Never throws — errors produce a null selection so execution
   * can proceed without a skill.
   *
   * @param step            The step to route.
   * @param context         Execution context (provides availableSkills, originalQuery).
   * @param previousFailure Optional description of a prior phantom/error for
   *                        this step so the model can choose a different approach.
   */
  private async selectSkill(
    step: PlanStep,
    context: ExecutionContext,
    previousFailure?: string,
  ): Promise<SkillSelection> {
    const skills = context.availableSkills;
    if (!skills || skills.length === 0) {
      return { skill: null, action: null, reasoning: 'no skills available' };
    }

    const skillBlock = skills
      .map((s) => {
        const actionLines =
          s.actions && s.actions.length > 0
            ? '\n  Actions:\n' + s.actions.map((a) => `    - ${a.name}: ${a.purpose}`).join('\n')
            : '';
        return `Skill: ${s.name} — ${s.description}${actionLines}`;
      })
      .join('\n\n');

    const userContent = [
      context.originalQuery ? `Original user intent: ${context.originalQuery}` : undefined,
      `Task step: ${step.description}`,
      `Available skills:\n${skillBlock}`,
      previousFailure ? `Previous attempt failed: ${previousFailure}` : undefined,
    ]
      .filter(Boolean)
      .join('\n\n');

    const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: SKILL_SELECT_SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ];

    try {
      const result = await this.llmCall({ messages: msgs });
      const parsed = tryParseJSON<SkillSelection>(result.content);
      if (parsed && 'skill' in parsed) {
        this.logger.debug(
          `[Executor] Skill selected for step "${step.description.slice(0, 60)}…": ` +
            `skill=${parsed.skill ?? 'none'}, action=${parsed.action ?? 'auto'} — ${parsed.reasoning}`,
        );
        return {
          skill: parsed.skill ?? null,
          action: parsed.action ?? null,
          reasoning: parsed.reasoning ?? '',
        };
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
      this.logger.warn(`[Executor] Skill selection LLM call failed (non-fatal): ${err}`);
    }

    return { skill: null, action: null, reasoning: 'selection failed or unparseable' };
  }

  /**
   * Execute a single plan step.
   *
   * Two-stage flow when `context.availableSkills` is provided:
   *  1. **Skill selection**: a lightweight LLM call picks the best skill/action
   *     for this step (or `null` if no skill is needed). This decouples the
   *     planner from skill knowledge — plans need no `[SKILL:…]` markers.
   *  2. **Execution + phantom retry**: the step description is annotated with
   *     the selected skill hint and sent to the execution LLM. If the model
   *     emits prose instead of a `[SKILL:…]{…}` marker, skill selection is
   *     retried with the error context and execution is re-attempted (up to
   *     `context.maxSkillRetries`, default 2) before surfacing a failure.
   *
   * When `step.skillHint` is already set (legacy plan format) the selection
   * sub-call is skipped and the existing hint is used directly, preserving
   * backward compatibility with older plan formats.
   *
   * The raw LLM output is returned in `rawOutput` so the calling layer
   * (agentInstance) can detect and dispatch any embedded skill invocations.
   */
  async executeStep(step: PlanStep, context: ExecutionContext): Promise<StepResult> {
    this.logger.info(
      `[Executor] Executing step "${step.description}" (id=${step.id}) ` +
        `for agent=${context.agentId}`,
    );

    const maxSkillRetries = context.maxSkillRetries ?? MAX_SKILL_RETRIES;

    // ── Dynamic skill selection ───────────────────────────────────────────────
    // When the step carries no pre-assigned hint and skills are available in
    // context, ask the LLM to pick the best skill/action. This lets the
    // planner produce plain-English steps without embedding skill knowledge.
    let selectedSkill: SkillSelection | null = null;
    if (step.skillHint) {
      // Backward compat: explicit hint assigned by planner (legacy plan format).
      selectedSkill = { skill: step.skillHint, action: null, reasoning: 'explicit planner hint' };
    } else if (context.availableSkills && context.availableSkills.length > 0) {
      selectedSkill = await this.selectSkill(step, context).catch((e) => {
        if (isAbortError(e)) throw e;
        this.logger.warn(`[Executor] Initial skill selection failed (non-fatal): ${e}`);
        return { skill: null, action: null, reasoning: 'selection error' };
      });
    }

    /**
     * Annotate the step description with the chosen skill hint so the
     * execution LLM knows exactly which skill/action to invoke.
     */
    const buildAnnotatedStep = (sel: SkillSelection | null): PlanStep => {
      if (!sel?.skill) return step;
      const skillMeta = context.availableSkills?.find((s) => s.name === sel.skill);
      let hint = `\n(You MUST invoke the skill "${sel.skill}" to complete this step.)`;
      if (sel.action) {
        hint += ` Use action "${sel.action}".`;
      }
      if (skillMeta?.actions && skillMeta.actions.length > 0) {
        const actionList = skillMeta.actions
          .map((a) => `"${a.name}" (${a.purpose})`)
          .join(', ');
        hint += `\nAvailable actions for "${sel.skill}": ${actionList}. Use ONLY these action names.`;
      }
      return { ...step, description: `${step.description}${hint}`, skillHint: sel.skill };
    };

    let execStep = buildAnnotatedStep(selectedSkill);
    let lastPhantomError = '';

    // ── Execution loop with phantom retry ─────────────────────────────────────
    for (let attempt = 0; attempt <= maxSkillRetries; attempt++) {
      const windowedMessages = buildExecutorMessages({
        conversationMessages: context.conversationMessages,
        lastToolCall: context.lastToolCall,
        lastToolResult: context.lastToolResult,
        skillInfo: context.skillInfo,
        windowSize: context.windowSize,
        maxToolOutputChars: context.maxToolOutputChars,
        contextTokenBudget: context.contextTokenBudget,
      });

      const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
        { role: 'system', content: STEP_SYSTEM_PROMPT },
        ...windowedMessages,
        {
          role: 'user',
          content:
            `Execute the following plan step:\n${execStep.description}` +
            (step.expectedOutcome ? `\nExpected outcome: ${step.expectedOutcome}` : ''),
        },
      ];

      let rawContent: string;
      try {
        const result = await this.llmCall({ messages });
        rawContent = result.content;
      } catch (err) {
        // Abort errors must propagate immediately.
        if (isAbortError(err)) throw err;
        const errorMsg = String(err);
        this.logger.error(
          `[Executor] Step "${step.description}" LLM call failed for agent=${context.agentId}: ${errorMsg}`,
        );
        return { stepId: step.id, stepDescription: step.description, success: false, error: errorMsg };
      }

      const output = rawContent.trim();

      // ── Phantom detection ──────────────────────────────────────────────────
      // When a skill was selected the execution LLM MUST emit a [SKILL:…]{…}
      // marker. If it narrated the action in prose instead, that is a phantom
      // invocation. Retry with a new skill selection (potentially a different
      // skill/action) before surfacing the failure to the verification layer.
      const needsMarker = !!selectedSkill?.skill;
      const hasAnyMarker = /\[SKILL:[^\]]+\]\{/i.test(rawContent);

      if (needsMarker && !hasAnyMarker) {
        lastPhantomError =
          `Skill "${selectedSkill!.skill}" was required but no invocation marker was emitted. ` +
          `The executor described the action in prose instead of calling the skill. ` +
          `Re-emit the step with a valid [SKILL:${selectedSkill!.skill}]{...} marker.`;
        this.logger.warn(
          `[Executor] Phantom invocation on attempt ${attempt + 1} for step ` +
            `"${step.description}" — skill "${selectedSkill!.skill}" not called`,
        );

        if (attempt < maxSkillRetries) {
          // Ask for a new (potentially different) skill selection and rebuild.
          const retrySelection = await this.selectSkill(step, context, lastPhantomError).catch((e) => {
            if (isAbortError(e)) throw e;
            this.logger.warn(`[Executor] Skill re-selection failed: ${e}`);
            return null;
          });

          if (retrySelection?.skill) {
            selectedSkill = retrySelection;
            execStep = buildAnnotatedStep(selectedSkill);
            this.logger.info(
              `[Executor] Retrying with new selection: skill="${retrySelection.skill}", ` +
                `action="${retrySelection.action ?? 'LLM choice'}"`,
            );
            continue;
          }
          // No viable alternative — fall through to fail.
        }

        return {
          stepId: step.id,
          stepDescription: step.description,
          success: false,
          error: lastPhantomError,
          rawOutput: rawContent,
        };
      }

      // ── Success ─────────────────────────────────────────────────────────────
      this.logger.info(
        `[Executor] Step "${step.description}" completed for agent=${context.agentId}`,
      );
      this.logger.debug(`[Executor] Output (first 200 chars): ${output.slice(0, 200)}`);

      return {
        stepId: step.id,
        stepDescription: step.description,
        success: true,
        output,
        rawOutput: rawContent,
      };
    }

    // Reached only when all phantom retries are exhausted without a success.
    return {
      stepId: step.id,
      stepDescription: step.description,
      success: false,
      error: lastPhantomError || `Skill invocation failed after ${maxSkillRetries + 1} attempts`,
    };
  }

  /**
   * Verify the result of a completed step.
   *
   * Asks the LLM whether the step succeeded and whether any corrective action
   * is needed.  Parses the structured JSON response and returns a
   * `VerificationResult`.
   *
   * @param stepResult        The result to verify.
   * @param plan              The full plan (for plan-revision context).
   * @param context           Execution context.
   * @param attempt           1-based retry attempt (for logging).
   * @param currentStepIndex  0-based index of the step being verified (used to
   *                          surface remaining steps to the verifier).
   */
  async verifyStep(
    stepResult: StepResult,
    plan: Plan,
    context: ExecutionContext,
    attempt: number,
    currentStepIndex: number = 0,
  ): Promise<VerificationResult> {
    this.logger.info(
      `[Executor] Verifying step "${stepResult.stepDescription}" ` +
        `attempt=${attempt} for agent=${context.agentId}`,
    );

    const statusLine = stepResult.success
      ? `Result: ${stepResult.output ?? '(no output)'}`
      : `Error: ${stepResult.error ?? '(unknown error)'}`;

    // Build the remaining-steps block so the verifier knows what comes next.
    const remainingSteps = plan.steps.slice(currentStepIndex + 1);
    const remainingStepsText =
      remainingSteps.length > 0
        ? `Remaining plan steps (not yet executed):\n${remainingSteps.map((s, i) => `${i + 1}. ${s.description}`).join('\n')}`
        : 'No remaining steps.';

    const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: VERIFY_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          `Original task: ${plan.originalQuery}`,
          `Step: ${stepResult.stepDescription}`,
          statusLine,
          stepResult.warnings?.length ? `Warnings: ${stepResult.warnings.join('; ')}` : '',
          remainingStepsText,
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
      // Abort errors must propagate so the reasoning loop terminates immediately.
      if (isAbortError(err)) throw err;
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
   * Adapt the remaining plan steps based on a confirmed tool result.
   *
   * Called automatically after any step that produced confirmed skill output
   * (a `[Skill ... output]:` line).  Asks a focused LLM call to rewrite the
   * remaining steps so they are concrete and grounded in the actual result —
   * replacing vague placeholders, removing satisfied steps, and eliminating
   * any conditional logic that should have been resolved by the discovery.
   *
   * This is SEPARATE from verification.  Verification handles success/retry.
   * Adaptation handles "given what we just learned, what do we do next?".
   *
   * @param originalQuery    The user's original request (anchor for intent).
   * @param stepDescription  The description of the just-completed step.
   * @param toolOutput       The confirmed skill output string.
   * @param remainingSteps   Remaining plan steps not yet executed.
   * @param context          Execution context (for LLM logging + abort).
   */
  async adaptPlanFromResult(
    originalQuery: string,
    stepDescription: string,
    toolOutput: string,
    remainingSteps: PlanStep[],
    context: ExecutionContext,
  ): Promise<AdaptationResult> {
    // Nothing to adapt when there are no steps left.
    if (remainingSteps.length === 0) {
      return { adapted: false, remainingSteps: [], reasoning: 'no remaining steps' };
    }

    this.logger.info(
      `[Executor] Adapting plan from result for agent=${context.agentId} ` +
        `— ${remainingSteps.length} remaining step(s)`,
    );

    const remainingText = remainingSteps
      .map((s, i) => `${i + 1}. ${s.description}`)
      .join('\n');

    const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: ADAPT_PLAN_PROMPT },
      {
        role: 'user',
        content: [
          `Original user request: ${originalQuery}`,
          `Completed step: ${stepDescription}`,
          `Tool result:\n${toolOutput}`,
          `Remaining plan steps:\n${remainingText}`,
        ].join('\n\n'),
      },
    ];

    let raw = '';
    try {
      const result = await this.llmCall({ messages: msgs });
      raw = result.content;
    } catch (err) {
      if (isAbortError(err)) throw err;
      this.logger.warn(`[Executor] Plan adaptation LLM call failed (non-fatal): ${err}`);
      return { adapted: false, remainingSteps, reasoning: `adaptation call failed: ${err}` };
    }

    interface AdaptResponse {
      adapted?: boolean;
      remainingSteps?: string[];
      reasoning?: string;
    }

    const parsed = tryParseJSON<AdaptResponse>(raw);
    if (!parsed || !Array.isArray(parsed.remainingSteps)) {
      this.logger.warn(
        `[Executor] Plan adaptation response unparseable — keeping original steps. ` +
          `Raw: ${raw.slice(0, 200)}`,
      );
      return { adapted: false, remainingSteps, reasoning: 'adaptation response unparseable' };
    }

    // If the LLM returned an empty array, it determined no further steps are needed.
    const newStepDescriptions = parsed.remainingSteps as string[];
    const adapted = parsed.adapted ?? newStepDescriptions.length !== remainingSteps.length;

    // Rebuild PlanStep objects preserving UUIDs where possible, assigning fresh
    // ones for genuinely new steps the LLM introduced.
    const { v4: uuidv4 } = await import('uuid');
    const adaptedSteps: PlanStep[] = newStepDescriptions.map((desc, i) => {
      const existing = remainingSteps[i];
      // Reuse the existing step's id when the description didn't change meaningfully.
      const reuseId =
        existing && existing.description.trim().toLowerCase() === desc.trim().toLowerCase();
      return {
        id: reuseId ? existing.id : uuidv4(),
        description: desc.trim(),
      };
    });

    this.logger.info(
      `[Executor] Plan adaptation: adapted=${adapted}, ` +
        `steps ${remainingSteps.length} → ${adaptedSteps.length}, ` +
        `reasoning="${parsed.reasoning ?? ''}"`,
    );

    return {
      adapted,
      remainingSteps: adaptedSteps,
      reasoning: parsed.reasoning ?? '',
    };
  }

  /**
   * ReAct “Thought” node — reason about a confirmed step result and determine
   * what must happen next to satisfy the original user intent.
   *
   * This method implements loop steps 2.3 → 2.7 of the user’s specified flow:
   *   2.3 Reason on the outcome of the action
   *   2.4 Determine the next step based on the reasoning
   *   2.5 Align the next step with original user intent
   *   2.6 Adjust the high-level plan if necessary
   *   2.7 Check stop condition (intentSatisfied=true → break the loop)
   *
   * Supersedes the passive `adaptPlanFromResult` call: instead of just
   * rewriting steps, this actively evaluates whether the task is done and,
   * if not, derives the exact concrete next action from the tool result.
   *
   * @param originalQuery     The user’s original request.
   * @param completedSteps    All steps executed so far (description + output).
   * @param currentStepOutput The confirmed output of the step just completed.
   * @param remainingSteps    Remaining plan steps not yet executed.
   * @param context           Execution context.
   */
  async reasonOnStepResult(
    originalQuery: string,
    completedSteps: Array<{ description: string; output: string; success: boolean }>,
    currentStepOutput: string | undefined,
    remainingSteps: PlanStep[],
    context: ExecutionContext,
  ): Promise<StepReasoningResult> {
    this.logger.info(
      `[Executor] ReAct reasoning step for agent=${context.agentId} ` +
        `— ${remainingSteps.length} remaining plan step(s)`,
    );

    // Build a compact history block (confirmed tool outputs only — no narration).
    const historyText =
      completedSteps.length > 0
        ? completedSteps
            .map(
              (s, i) =>
                `${i + 1}. ${s.description}\n   ` +
                (s.success ? `Confirmed: ${s.output}` : `Failed: ${s.output}`),
            )
            .join('\n')
        : '(no prior steps)';

    const remainingText =
      remainingSteps.length > 0
        ? remainingSteps.map((s, i) => `${i + 1}. ${s.description}`).join('\n')
        : '(no remaining steps — assess whether intent is satisfied)';

    const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: INTER_STEP_REASONING_PROMPT },
      {
        role: 'user',
        content: [
          `Original user request: ${originalQuery}`,
          `Execution history (completed steps with confirmed results):\n${historyText}`,
          currentStepOutput !== undefined
            ? `Step just confirmed:\n   Result: ${currentStepOutput}`
            : `Step just confirmed:\n   (none)`,
          `Remaining plan steps (not yet executed):\n${remainingText}`,
        ].join('\n\n'),
      },
    ];

    let raw = '';
    try {
      const result = await this.llmCall({ messages: msgs });
      raw = result.content;
    } catch (err) {
      if (isAbortError(err)) throw err;
      this.logger.warn(`[Executor] ReAct reasoning LLM call failed (non-fatal): ${err}`);
      // On failure, preserve the original remaining steps and continue the loop.
      return {
        intentSatisfied: false,
        reasoning: `reasoning call failed: ${err}`,
        accomplishedSummary: '',
        nextSteps: remainingSteps,
      };
    }

    interface ReasoningResponse {
      intentSatisfied?: boolean;
      reasoning?: string;
      accomplishedSummary?: string;
      nextSteps?: string[];
    }

    const parsed = tryParseJSON<ReasoningResponse>(raw);
    if (!parsed || typeof parsed.intentSatisfied !== 'boolean') {
      this.logger.warn(
        `[Executor] ReAct reasoning response unparseable — keeping original steps. ` +
          `Raw: ${raw.slice(0, 200)}`,
      );
      return {
        intentSatisfied: false,
        reasoning: 'reasoning response unparseable',
        accomplishedSummary: '',
        nextSteps: remainingSteps,
      };
    }

    const rawNextSteps: string[] = Array.isArray(parsed.nextSteps) ? parsed.nextSteps : [];

    // Rebuild PlanStep objects reusing existing UUIDs where descriptions match.
    const { v4: uuidv4 } = await import('uuid');
    const newPlanSteps: PlanStep[] = rawNextSteps.map((desc, i) => {
      const existing = remainingSteps[i];
      const reuseId =
        existing &&
        existing.description.trim().toLowerCase() === desc.trim().toLowerCase();
      return { id: reuseId ? existing.id : uuidv4(), description: desc.trim() };
    });

    const logMsg =
      `[Executor] ReAct reasoning: intentSatisfied=${parsed.intentSatisfied}, ` +
      `nextSteps=${newPlanSteps.length}, reasoning="${parsed.reasoning ?? ''}"`; 
    this.logger.info(logMsg);
    // also emit to the global system logger for visibility across agents
    getSystemLogger().info(logMsg);

    return {
      intentSatisfied: parsed.intentSatisfied,
      reasoning: parsed.reasoning ?? '',
      accomplishedSummary: parsed.accomplishedSummary ?? '',
      nextSteps: newPlanSteps,
    };
  }

  /**
   * Diagnose the root cause of a failed plan step.
   *
   * Runs a focused LLM sub-call that:
   *  1. Classifies the error (transient / semantic / permission / resource_missing).
   *  2. Identifies the concrete root cause.
   *  3. Suggests an actionable fix for the retry.
   *  4. Declares whether a plan revision is required.
   *
   * This is the "Reason why it failed" node in the Reason+Act loop and is
   * always called BEFORE `verifyStep` so the retry loop can make an informed
   * decision rather than blindly re-attempting the same call.
   *
   * Falls back to static heuristics when the LLM call is unavailable.
   */
  async diagnoseFailure(
    failedStep: StepResult,
    plan: Plan,
    context: ExecutionContext,
  ): Promise<FailureDiagnosis> {
    this.logger.info(
      `[Executor] Diagnosing failure for step "${failedStep.stepDescription}" ` +
        `— agent=${context.agentId}`,
    );

    const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: DIAGNOSE_FAILURE_PROMPT },
      {
        role: 'user',
        content: [
          `Original task: ${plan.originalQuery}`,
          `Failed step: ${failedStep.stepDescription}`,
          `Error: ${failedStep.error ?? '(no error message)'}`,
          failedStep.output
            ? `Partial output: ${failedStep.output.slice(0, 400)}`
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
      },
    ];

    try {
      const result = await this.llmCall({ messages: msgs });
      const parsed = tryParseJSON<FailureDiagnosis>(result.content);
      if (parsed && parsed.errorCategory) {
        this.logger.info(
          `[Executor] Failure diagnosis: category=${parsed.errorCategory}, ` +
            `canRetry=${parsed.canRetry}, needsPlanRevision=${parsed.needsPlanRevision}, ` +
            `rootCause="${parsed.rootCause}"`,
        );
        return {
          errorCategory: parsed.errorCategory,
          rootCause: parsed.rootCause ?? '',
          canRetry: parsed.canRetry ?? false,
          suggestedFix: parsed.suggestedFix ?? '',
          needsPlanRevision: parsed.needsPlanRevision ?? false,
        };
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
      this.logger.warn(`[Executor] Failure diagnosis LLM call failed (non-fatal): ${err}`);
    }

    // Static fallback: use heuristic patterns from classifySkillError.
    const errText = failedStep.error ?? '';
    const isSemanticByHeuristic =
      /unknown action|unsupported.{0,20}action|action.{0,30}not (?:found|supported|available)|missing required param|params? validation failed|rejected|not a valid action|Supported:|does not (?:support|implement|expose)|no invocation marker was emitted|described the action in prose|require a skill invocation but none was made|appears to require a skill invocation/i.test(
        errText,
      );
    const isTransientByHeuristic =
      /timeout|ECONNRESET|rate.?limit|429|503|ENOTFOUND/i.test(errText);
    const isMissingByHeuristic =
      /ENOENT|no such file|not found|does not exist/i.test(errText) && !isSemanticByHeuristic;

    const errorCategory: FailureDiagnosis['errorCategory'] = isSemanticByHeuristic
      ? 'semantic'
      : isTransientByHeuristic
        ? 'transient'
        : isMissingByHeuristic
          ? 'resource_missing'
          : 'unknown';

    return {
      errorCategory,
      rootCause: `Heuristic classification from error text: "${errText.slice(0, 120)}"`,
      canRetry: !isSemanticByHeuristic,
      suggestedFix: isSemanticByHeuristic
        ? 'Revise the plan step to use a supported action with correct parameters.'
        : isTransientByHeuristic
          ? 'Retry with exponential back-off after a short delay.'
          : isMissingByHeuristic
            ? 'Verify that the prerequisite resource was created by an earlier step.'
            : 'Retry; if it fails again, revise the plan.',
      needsPlanRevision: isSemanticByHeuristic,
    };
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
      // Abort errors must propagate so the reasoning loop terminates immediately.
      if (isAbortError(err)) throw err;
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
      // Attempt to repair the JSON before giving up.
      this.logger.warn(
        `[Executor] Could not parse final reflection response; attempting repair. ` +
          `Raw: ${raw.slice(0, 200)}`,
      );
      const repaired = repairReflectionJSON(raw);
      if (repaired) {
        this.logger.info(`[Executor] Final reflection JSON repaired successfully.`);
        const out: FinalReflectionResult = {
          satisfied: typeof repaired.satisfied === 'boolean' ? repaired.satisfied : true,
          unresolvedIssues: Array.isArray(repaired.unresolvedIssues)
            ? (repaired.unresolvedIssues as string[])
            : [],
          proposedFollowUps: Array.isArray(repaired.proposedFollowUps)
            ? (repaired.proposedFollowUps as string[])
            : [],
          saveMemory:
            repaired.saveMemory && typeof repaired.saveMemory === 'object'
              ? (repaired.saveMemory as { content: string; tags: string[] })
              : undefined,
          notes: typeof repaired.notes === 'string' ? repaired.notes : undefined,
        };
        this.logger.info(
          `[Executor] Final reflection (repaired): satisfied=${out.satisfied}`,
        );
        return out;
      }

      // Repair failed — surface a sanitized fallback (never leak planner JSON).
      this.logger.warn(
        `[Executor] Final reflection repair failed. Surfacing sanitized fallback.`,
      );
      // Strip any JSON-looking fragments and limit length before surfacing.
      const sanitizedRaw = raw
        .replace(/\{[^}]{0,800}\}/gs, '[internal structure omitted]')
        .slice(0, 500)
        .trim();
      return {
        satisfied: true,
        unresolvedIssues: [],
        proposedFollowUps: [],
        notes: 'Final reflection response could not be parsed.',
        rawReflection: sanitizedRaw,
        parseFailed: true,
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
