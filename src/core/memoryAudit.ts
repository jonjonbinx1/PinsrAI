/**
 * memoryAudit.ts — Audit logging for the agent memory store.
 * Writes structured audit entries to ~/.pinsrAI/agents/<agent-id>/logs/memory-audit.log
 *
 * Security: Never log secrets, raw sanitized content, or PII.
 */

import * as fs from 'fs';
import * as path from 'path';
import { agentLogsDir, ensureDir } from './pinsrPaths';
import { AuditEntry } from './memoryTypes';

const AUDIT_FILENAME = 'memory-audit.log';

/**
 * Append an audit entry to the agent's memory audit log.
 */
export function writeAuditEntry(entry: AuditEntry): void {
  const logDir = agentLogsDir(entry.agentId);
  ensureDir(logDir);
  const logPath = path.join(logDir, AUDIT_FILENAME);

  const line = JSON.stringify({
    timestamp: entry.timestamp,
    action: entry.action,
    memoryId: entry.memoryId ?? undefined,
    detail: entry.detail ?? undefined,
  });

  try {
    fs.appendFileSync(logPath, line + '\n', 'utf-8');
  } catch {
    // Best-effort logging — don't crash if write fails
  }
}

/**
 * Read audit log entries for an agent.
 * Returns parsed entries, skipping malformed lines.
 */
export function readAuditLog(agentId: string): AuditEntry[] {
  const logPath = path.join(agentLogsDir(agentId), AUDIT_FILENAME);
  if (!fs.existsSync(logPath)) return [];

  const lines = fs.readFileSync(logPath, 'utf-8').split('\n').filter(Boolean);
  const entries: AuditEntry[] = [];

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      entries.push({
        timestamp: parsed.timestamp,
        agentId,
        action: parsed.action,
        memoryId: parsed.memoryId,
        detail: parsed.detail,
      });
    } catch {
      // Skip malformed lines
    }
  }

  return entries;
}
