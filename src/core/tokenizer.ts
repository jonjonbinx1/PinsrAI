/**
 * tokenizer.ts — Lightweight token estimation without external dependencies.
 *
 * Uses a calibrated character-to-token ratio approximation (~4 chars/token)
 * that works reasonably well across OpenAI and Anthropic models for English
 * text — accurate to within ±15% for most practical inputs.
 *
 * When actual usage counts come back from the provider (LLMCallResult.usage)
 * callers should prefer those over these estimates.
 */

/** Rough characters-per-token ratio for Latin-script English text. */
const CHARS_PER_TOKEN = 4;

/** Fixed overhead per message for role + formatting tokens. */
const PER_MESSAGE_OVERHEAD = 4;

/**
 * Estimate the number of tokens in a string.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Estimate the total token count for an array of messages (as sent to the
 * LLM), including per-message overhead.
 */
export function estimateMessageTokens(
  messages: Array<{ role: string; content: string }>,
): number {
  let total = 0;
  for (const msg of messages) {
    total += PER_MESSAGE_OVERHEAD + estimateTokens(msg.content);
  }
  return total;
}

/**
 * Known context window sizes (tokens) for common models.
 * Used for adaptive routing decisions.
 *
 * Prefix-matched: 'claude-sonnet-4' matches 'claude-sonnet-4-20251120', etc.
 */
export const MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  // ── OpenAI ──────────────────────────────────────────────────────────────
  'gpt-4o': 128_000,
  'gpt-4o-mini': 128_000,
  'gpt-4-turbo': 128_000,
  'gpt-4-32k': 32_768,
  'gpt-4': 8_192,
  'gpt-3.5-turbo-16k': 16_385,
  'gpt-3.5-turbo': 16_385,
  'o1': 200_000,
  'o1-mini': 128_000,
  'o3': 200_000,
  'o3-mini': 200_000,
  'o4-mini': 200_000,
  // ── Anthropic ────────────────────────────────────────────────────────────
  'claude-opus-4': 200_000,
  'claude-sonnet-4': 200_000,
  'claude-3-5-sonnet': 200_000,
  'claude-3-5-haiku': 200_000,
  'claude-3-opus': 200_000,
  'claude-3-sonnet': 200_000,
  'claude-3-haiku': 200_000,
  'claude-2': 200_000,
  'claude-instant': 100_000,
};

/**
 * Return the known context window size for a model, or a conservative
 * default (32 000 tokens) when the model is unrecognised.
 */
export function getModelContextWindow(model: string): number {
  const lower = model.toLowerCase();
  // Longest-prefix match to avoid 'gpt-4' swallowing 'gpt-4o'
  let bestLen = 0;
  let bestSize = 32_000; // conservative fallback
  for (const [prefix, size] of Object.entries(MODEL_CONTEXT_WINDOWS)) {
    if (lower.startsWith(prefix.toLowerCase()) && prefix.length > bestLen) {
      bestLen = prefix.length;
      bestSize = size;
    }
  }
  return bestSize;
}

/**
 * Return true when the estimated token usage of the message array exceeds
 * a fraction of the named model's context window.
 *
 * @param pressureRatio  Fraction of the context window that constitutes
 *                       "pressure" — default 0.75 (75 %).
 */
export function isContextPressured(
  messages: Array<{ role: string; content: string }>,
  model: string,
  pressureRatio = 0.75,
): boolean {
  const estimated = estimateMessageTokens(messages);
  const limit = getModelContextWindow(model);
  return estimated >= limit * pressureRatio;
}

/**
 * Return models from a fallback chain sorted so that models with larger
 * context windows come first when the current message load is high.
 */
export function preferHighContextModels<T extends { model: string }>(
  chain: T[],
  messages: Array<{ role: string; content: string }>,
): T[] {
  if (!isContextPressured(messages, chain[0]?.model ?? '')) return chain;
  return [...chain].sort((a, b) => {
    const wa = getModelContextWindow(a.model);
    const wb = getModelContextWindow(b.model);
    return wb - wa; // descending by window size
  });
}
