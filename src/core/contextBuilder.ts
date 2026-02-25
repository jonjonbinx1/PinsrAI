/**
 * contextBuilder.ts — Utilities for building clean, normalized contexts
 * for planner and executor calls.
 *
 * Guarantees:
 *  - Planner always receives a fresh, skill-injected context that contains NO
 *    prior conversation turns (prevents context bleed across user messages).
 *  - Executor only sees a bounded window of recent messages plus a single
 *    last-tool-call / last-tool-result pair.
 *  - Tool outputs are normalized: ANSI stripped, stack traces collapsed,
 *    output truncated to a reasonable size.
 *  - Errors are grouped into a single compact summary block.
 */

import { StepResult } from './executor';
import { estimateMessageTokens } from './tokenizer';

// ─── Constants ────────────────────────────────────────────────────────────────

/** Fallback: maximum recent non-system messages when no override is provided. */
const DEFAULT_EXECUTOR_WINDOW = 6;

/** Fallback: maximum characters for a single normalised tool output. */
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 800;

/** Maximum characters for a single error description in the grouped summary. */
const MAX_ERROR_CHARS = 400;
/** Maximum characters to include from a skill prompt when injecting into planner context. */
const MAX_SKILL_PROMPT_CHARS = 800;

// ─── Planner context ──────────────────────────────────────────────────────────

/**
 * Build a minimal, *clean* message array for the planning LLM call.
 *
 * Includes ONLY:
 *  1. The SOUL system prompt (if any).
 *  2. A compact list of available skills.
 *  3. Up to 5 recalled memories.
 *  4. The user query as a `user` turn.
 *
 * Deliberately excludes all prior conversation history so the planner
 * starts each user message from a blank slate.
 */
export function buildPlannerMessages(params: {
  soulPrompt: string;
  memories: string[];
  skills: Array<{
    name: string;
    description: string;
    requiresCode: boolean;
    prompt?: string;
    usage?: string;
    actions?: Array<{ name: string; purpose: string; examples?: string }>;
  }>;
  userQuery: string;
}): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];

  if (params.soulPrompt) {
    messages.push({ role: 'system', content: params.soulPrompt });
  }

  if (params.memories.length > 0) {
    const capped = params.memories.slice(0, 5);
    messages.push({
      role: 'system',
      content: `Relevant memories:\n${capped.join('\n')}`,
    });
  }

  if (params.skills.length > 0) {
    messages.push({
      role: 'system',
      content: describeSkills(params.skills),
    });
  }

  messages.push({
    role: 'user',
    content:
      `Produce a step-by-step plan for the following task:\n${params.userQuery}\n\n` +
      `Remember: each step must produce a verifiable, observable outcome. ` +
      `Do not include pure reasoning or identification steps — fold all necessary context ` +
      `directly into the description of the action step that uses it.`,
  });

  return messages;
}

// ─── Executor context ─────────────────────────────────────────────────────────

/**
 * Build a bounded message array for a step-execution LLM call.
 *
 * Takes:
 *  - The first system message from the conversation (SOUL prompt).
 *  - The last MAX_EXECUTOR_HISTORY non-system messages.
 *  - Optionally appends a single last-tool-call / last-tool-result pair.
 *
 * After message-count windowing a second pass trims the oldest non-system
 * messages until the estimated token count falls within `contextTokenBudget`
 * (Gap 1 — Token-budget windowing).
 */
export function buildExecutorMessages(params: {
  conversationMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  lastToolCall?: string;
  lastToolResult?: string;
  /** Optional precomputed skill list string to inject every step. */
  skillInfo?: string;
  /** Override the default executor window size (number of non-system messages). */
  windowSize?: number;
  /** Override the default max characters for the last tool result. */
  maxToolOutputChars?: number;
  /**
   * Estimated token budget for the assembled context.  When set, the windowed
   * non-system messages are further trimmed oldest-first until the total fits.
   * Default: no token-budget enforcement (legacy behaviour).
   */
  contextTokenBudget?: number;
}): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const { conversationMessages, lastToolCall, lastToolResult, windowSize, maxToolOutputChars, contextTokenBudget } = params;
  const effectiveWindow = windowSize ?? DEFAULT_EXECUTOR_WINDOW;

  // Keep the first system message (SOUL prompt) for personality/rules.
  const systemMsgs = conversationMessages.filter((m) => m.role === 'system').slice(0, 1);
  // Window the non-system tail to prevent context explosion.
  const nonSystemMsgs = conversationMessages.filter((m) => m.role !== 'system');
  let windowed = nonSystemMsgs.slice(-effectiveWindow);

  // ── Token-budget enforcement (Gap 1) ────────────────────────────────────
  if (contextTokenBudget && contextTokenBudget > 0) {
    // Reserve tokens for system messages + the injected tool call/result pair.
    const reservedForSystem = estimateMessageTokens(systemMsgs);
    const toolCallTokens = lastToolCall ? 4 + Math.ceil(lastToolCall.length / 4) : 0;
    const toolResultTokens = lastToolResult
      ? 4 + Math.ceil(Math.min(lastToolResult.length, maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS) / 4)
      : 0;
    const available = contextTokenBudget - reservedForSystem - toolCallTokens - toolResultTokens;

    // Trim oldest non-system messages until estimated tokens fit within budget.
    while (windowed.length > 1 && estimateMessageTokens(windowed) > available) {
      windowed = windowed.slice(1);
    }
  }

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    ...systemMsgs,
  ];

  // Inject explicit skill list if provided to prevent hallucinations.
  if (params.skillInfo) {
    messages.push({ role: 'system', content: params.skillInfo });
  }

  messages.push(...windowed);

  if (lastToolCall) {
    messages.push({ role: 'assistant', content: `Last tool call: ${lastToolCall}` });
  }
  if (lastToolResult) {
    messages.push({
      role: 'system',
      content: `Last tool result:\n${normalizeToolOutput(lastToolResult, maxToolOutputChars)}`,
    });
  }

  return messages;
}

// ─── Tool output normalization ────────────────────────────────────────────────

/**
 * Normalize raw tool / skill output before it enters the LLM context.
 *
 * Steps applied:
 *  1. Strip ANSI escape codes.
 *  2. Collapse multi-line stack traces into a one-line summary.
 *  3. Collapse runs of blank lines.
 *  4. Truncate to maxChars (default: DEFAULT_MAX_TOOL_OUTPUT_CHARS).
 */
export function normalizeToolOutput(raw: string, maxChars?: number): string {
  if (!raw || raw.trim() === '') return '(empty output)';
  const limit = maxChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;

  // 1. Strip ANSI / VT-100 escape codes
  // eslint-disable-next-line no-control-regex
  let out = raw.replace(/\x1B\[[0-9;]*[mGKHFJA-Za-z]/g, '');

  // 2. Collapse stack traces: keep only the first Error line
  out = out.replace(
    /((?:Error|TypeError|RangeError|ReferenceError|SyntaxError):[^\n]*)((?:\n\s+at [^\n]+)+)/g,
    (_, header) => `${header.trim()} [stack trace omitted]`,
  );

  // 3. Collapse excessive blank lines
  out = out.replace(/\n{3,}/g, '\n\n').trim();

  // 4. Truncate
  if (out.length > limit) {
    out = out.slice(0, limit) + ' … [output truncated]';
  }

  return out;
}

// ─── Error grouping ───────────────────────────────────────────────────────────

/**
 * Group all failed step results into a single compact summary string.
 * Returns null when there are no failures so callers can omit the block.
 *
 * Each entry is capped at MAX_ERROR_CHARS to prevent error dumps from
 * filling the LLM context.
 */
export function groupErrors(results: StepResult[]): string | null {
  const failures = results.filter((r) => !r.success);
  if (failures.length === 0) return null;

  const lines = failures.map((f, i) => {
    const raw = f.error ?? '(unknown error)';
    // Strip stack trace from error text
    const firstLine = raw.split('\n')[0];
    const err = firstLine.slice(0, MAX_ERROR_CHARS);
    return `${i + 1}. [${f.stepDescription}]: ${err}`;
  });

  return `${failures.length} step(s) failed:\n${lines.join('\n')}`;
}

// ─── Skill description ────────────────────────────────────────────────────────

/**
 * Render the skill list as a compact, injection-ready string.
 * Returns an empty string when no skills are available.
 */
export function describeSkills(
  skills: Array<{
    name: string;
    description: string;
    requiresCode: boolean;
    prompt?: string;
    usage?: string;
    actions?: Array<{ name: string; purpose: string; examples?: string }>;
  }>,
): string {
  if (skills.length === 0) return '';

  const lines = skills.map((s) => {
    const typeTag = s.requiresCode ? 'executable' : 'prompt-only';
    const usageLine = s.usage ? ` — ${s.usage}` : '';
    const header = `- ${s.name}${usageLine} [${typeTag}]`;

    if (s.requiresCode && s.actions && s.actions.length > 0) {
      // Executable skill: list each action with its purpose and one canonical example.
      const actionLines = s.actions.map((a) => {
        let line = `    • ${a.name}: ${a.purpose}`;
        if (a.examples) {
          // Take the first non-empty example line only (keep tokens lean).
          const firstExample = a.examples.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
          if (firstExample) line += `\n      Example: ${firstExample}`;
        }
        return line;
      });
      return `${header}\n  Actions:\n${actionLines.join('\n')}`;
    }

    // Prompt-only skill: include truncated prompt body.
    if (!s.requiresCode && s.prompt && String(s.prompt).trim() !== '') {
      let p = String(s.prompt).trim();
      if (p.length > MAX_SKILL_PROMPT_CHARS) {
        p = p.slice(0, MAX_SKILL_PROMPT_CHARS) + ' … [prompt truncated]';
      }
      return `${header}\nPrompt:\n${p}`;
    }

    return header;
  });

  return [
    'Available skills — only use names from this list, never hallucinate a skill name.',
    'Invoke executable skills: [SKILL:<skillName>]{"action":"<action>","params":{}}',
    'Invoke prompt-only skills: [SKILL:<skillName>]{free text input}',
    ...lines,
  ].join('\n');
}

// ─── Final-reflection repair ──────────────────────────────────────────────────

/**
 * Attempt to repair a malformed final-reflection JSON string.
 *
 * Tries several heuristics in order:
 *  1. Unwrap markdown code fences.
 *  2. Extract the first `{...}` block.
 *  3. Return null if nothing parseable is found.
 */
export function repairReflectionJSON(raw: string): Record<string, unknown> | null {
  if (!raw) return null;

  // 1. Strip markdown code fences
  const stripped = raw
    .replace(/^```(?:json)?[\r\n]*/i, '')
    .replace(/[\r\n]*```\s*$/, '')
    .trim();

  // 2. Try direct parse
  try {
    return JSON.parse(stripped) as Record<string, unknown>;
  } catch {
    /* fall through */
  }

  // 3. Extract first balanced {...} block
  const braceStart = stripped.indexOf('{');
  if (braceStart === -1) return null;

  let depth = 0;
  for (let i = braceStart; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '"') {
      // skip string contents
      i++;
      while (i < stripped.length) {
        if (stripped[i] === '\\') { i += 2; continue; }
        if (stripped[i] === '"') break;
        i++;
      }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const candidate = stripped.slice(braceStart, i + 1);
        try {
          return JSON.parse(candidate) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}
