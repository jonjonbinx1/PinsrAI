/**
 * verificationStore.ts — Persists and loads verification state per agent.
 * Stores per-skill verification records under ~/.pinsrAI/agents/<id>/verification/
 */

import * as fs from 'fs';
import { agentVerificationDir, agentVerificationPath, ensureDir } from './pinsrPaths';
import { VerificationRecord } from '../skills/skillTypes';
import { getAgentLogger } from './logging';

/**
 * Save a verification record for a specific agent and skill.
 */
export function saveVerificationRecord(agentId: string, record: VerificationRecord): void {
  const logger = getAgentLogger(agentId);
  const filePath = agentVerificationPath(agentId, record.skillName);
  ensureDir(agentVerificationDir(agentId));

  try {
    fs.writeFileSync(filePath, JSON.stringify(record, null, 2), 'utf-8');
  } catch (err) {
    logger.error(`Failed to save verification record for ${record.skillName}: ${err}`);
  }
}

/**
 * Load a verification record for a specific agent and skill.
 */
export function loadVerificationRecord(
  agentId: string,
  skillName: string,
): VerificationRecord | null {
  const filePath = agentVerificationPath(agentId, skillName);

  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw) as VerificationRecord;
  } catch {
    return null;
  }
}

/**
 * Load all verification records for an agent.
 */
export function loadAllVerificationRecords(agentId: string): Map<string, VerificationRecord> {
  const records = new Map<string, VerificationRecord>();
  const dir = agentVerificationDir(agentId);

  if (!fs.existsSync(dir)) return records;

  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  for (const file of files) {
    const skillName = file.replace('.json', '');
    const record = loadVerificationRecord(agentId, skillName);
    if (record) {
      records.set(skillName, record);
    }
  }

  return records;
}

/**
 * Clear all verification records for an agent.
 */
export function clearVerificationRecords(agentId: string): void {
  const dir = agentVerificationDir(agentId);
  if (fs.existsSync(dir)) {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    for (const file of files) {
      fs.unlinkSync(`${dir}/${file}`);
    }
  }
}
