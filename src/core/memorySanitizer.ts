/**
 * memorySanitizer.ts — Sanitizes memory content before persistence.
 * Redacts API keys, common PII patterns (emails, phone numbers, SSNs),
 * and produces a redaction log for audit purposes.
 *
 * Security: Never log the raw content or the redacted secrets.
 */

import { SanitizeResult } from './memoryTypes';

// ─── Redaction Patterns ──────────────────────────────────────────────────────

interface RedactionRule {
  name: string;
  pattern: RegExp;
  replacement: string;
}

const REDACTION_RULES: RedactionRule[] = [
  // API keys — common providers
  {
    name: 'OpenAI API Key',
    pattern: /sk-[A-Za-z0-9_-]{20,}/g,
    replacement: '[REDACTED:openai-key]',
  },
  {
    name: 'Anthropic API Key',
    pattern: /sk-ant-[A-Za-z0-9_-]{20,}/g,
    replacement: '[REDACTED:anthropic-key]',
  },
  {
    name: 'Tavily API Key',
    pattern: /tvly-[A-Za-z0-9_-]{20,}/g,
    replacement: '[REDACTED:tavily-key]',
  },
  // Generic long secret-like strings (e.g., Bearer tokens)
  {
    name: 'Bearer Token',
    pattern: /Bearer\s+[A-Za-z0-9._\-\/+=]{20,}/gi,
    replacement: '[REDACTED:bearer-token]',
  },
  // Generic API key patterns
  {
    name: 'Generic API Key',
    pattern: /(?:api[_-]?key|apikey|api[_-]?secret|secret[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9_\-]{16,}["']?/gi,
    replacement: '[REDACTED:api-key]',
  },
  // PII: Email addresses
  {
    name: 'Email Address',
    pattern: /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g,
    replacement: '[REDACTED:email]',
  },
  // PII: US phone numbers
  {
    name: 'Phone Number',
    pattern: /(?:\+?1[-.\s]?)?(?:\(?\d{3}\)?[-.\s]?)?\d{3}[-.\s]?\d{4}\b/g,
    replacement: '[REDACTED:phone]',
  },
  // PII: Social Security Numbers
  {
    name: 'SSN',
    pattern: /\b\d{3}-\d{2}-\d{4}\b/g,
    replacement: '[REDACTED:ssn]',
  },
  // PII: Credit Card numbers (basic Luhn-like pattern)
  {
    name: 'Credit Card',
    pattern: /\b(?:\d{4}[-\s]?){3}\d{4}\b/g,
    replacement: '[REDACTED:credit-card]',
  },
];

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Sanitize content by redacting secrets and PII.
 * Returns the cleaned content and a log of what was redacted (no raw values).
 */
export function sanitize(content: string): SanitizeResult {
  let sanitized = content;
  const redactionLog: string[] = [];

  for (const rule of REDACTION_RULES) {
    const matches = sanitized.match(rule.pattern);
    if (matches && matches.length > 0) {
      sanitized = sanitized.replace(rule.pattern, rule.replacement);
      redactionLog.push(`${rule.name}: ${matches.length} occurrence(s) redacted`);
    }
  }

  return { sanitizedContent: sanitized, redactionLog };
}

/**
 * Check if content contains any sensitive patterns without modifying it.
 * Useful for pre-checks.
 */
export function containsSensitive(content: string): boolean {
  for (const rule of REDACTION_RULES) {
    if (rule.pattern.test(content)) {
      // Reset lastIndex for global regexes
      rule.pattern.lastIndex = 0;
      return true;
    }
  }
  return false;
}
