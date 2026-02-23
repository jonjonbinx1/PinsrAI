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

// ─── Constants ────────────────────────────────────────────────────────────────

/** Maximum recent non-system messages passed to the executor. */
const MAX_EXECUTOR_HISTORY = 6;

/** Maximum characters for a single normalised tool output. */
const MAX_TOOL_OUTPUT_CHARS = 800;

/** Maximum characters for a single error description in the grouped summary. */
const MAX_ERROR_CHARS = 400;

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
  skills: Array<{ name: string; description: string; requiresCode: boolean }>;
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
    content: `Produce a step-by-step plan for the following task:\n${params.userQuery}`,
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
 * This prevents unbounded context from accumulating across many tool steps.
 */
export function buildExecutorMessages(params: {
  conversationMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  lastToolCall?: string;
  lastToolResult?: string;
}): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const { conversationMessages, lastToolCall, lastToolResult } = params;

  // Keep the first system message (SOUL prompt) for personality/rules.
  const systemMsgs = conversationMessages.filter((m) => m.role === 'system').slice(0, 1);
  // Window the non-system tail to prevent context explosion.
  const nonSystemMsgs = conversationMessages.filter((m) => m.role !== 'system');
  const windowed = nonSystemMsgs.slice(-MAX_EXECUTOR_HISTORY);

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    ...systemMsgs,
    ...windowed,
  ];

  if (lastToolCall) {
    messages.push({ role: 'assistant', content: `Last tool call: ${lastToolCall}` });
  }
  if (lastToolResult) {
    messages.push({
      role: 'system',
      content: `Last tool result:\n${normalizeToolOutput(lastToolResult)}`,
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
 *  4. Truncate to MAX_TOOL_OUTPUT_CHARS.
 */
export function normalizeToolOutput(raw: string): string {
  if (!raw || raw.trim() === '') return '(empty output)';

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
  if (out.length > MAX_TOOL_OUTPUT_CHARS) {
    out = out.slice(0, MAX_TOOL_OUTPUT_CHARS) + ' … [output truncated]';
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
  skills: Array<{ name: string; description: string; requiresCode: boolean }>,
): string {
  if (skills.length === 0) return '';

  const lines = skills.map(
    (s) => `- ${s.name}: ${s.description} [${s.requiresCode ? 'executable' : 'prompt-only'}]`,
  );

  return [
    'Available skills (ONLY use skills from this exact list — do not hallucinate skill names):',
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
