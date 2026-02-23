/**
 * skillUiConfig.ts — Read/write/resolve per-skill UI configuration.
 *
 * Config is stored in two layers with the following precedence:
 *   1. Per-agent (highest):  ~/.pinsrAI/agents/<agentId>/skill-config/<skillName>.yaml
 *   2. Global   (fallback):  ~/.pinsrAI/skill-config/<skillName>.yaml
 *
 * `resolveSkillConfig` merges the two layers so the caller always gets a
 * single flat map with a parallel `_sources` map indicating where each key
 * originated ('global' | 'agent').
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { ensureDir, pinsrRoot, agentDir } from './pinsrPaths';
import { SkillUiSchema, validateUiConfig } from '../skills/skillUiSchema';

// ─── Path Helpers ─────────────────────────────────────────────────────────────

/** ~/.pinsrAI/skill-config/<skillName>.yaml */
export function globalSkillConfigPath(skillName: string): string {
  return path.join(pinsrRoot(), 'skill-config', `${sanitizeFileName(skillName)}.yaml`);
}

/** ~/.pinsrAI/agents/<agentId>/skill-config/<skillName>.yaml */
export function agentSkillConfigPath(agentId: string, skillName: string): string {
  return path.join(agentDir(agentId), 'skill-config', `${sanitizeFileName(skillName)}.yaml`);
}

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_');
}

// ─── I/O ──────────────────────────────────────────────────────────────────────

function readConfigFile(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = yaml.load(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Corrupt file — treat as empty rather than crashing
  }
  return {};
}

function writeConfigFile(filePath: string, values: Record<string, unknown>): void {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, yaml.dump(values, { lineWidth: 120 }), 'utf-8');
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Read the global-scope config for a skill (may be empty). */
export function getGlobalSkillConfig(skillName: string): Record<string, unknown> {
  return readConfigFile(globalSkillConfigPath(skillName));
}

/** Persist the global-scope config for a skill. */
export function setGlobalSkillConfig(
  skillName: string,
  values: Record<string, unknown>,
): void {
  writeConfigFile(globalSkillConfigPath(skillName), values);
}

/** Read the per-agent config for a skill (may be empty). */
export function getAgentSkillConfig(
  agentId: string,
  skillName: string,
): Record<string, unknown> {
  return readConfigFile(agentSkillConfigPath(agentId, skillName));
}

/** Persist per-agent config for a skill (only stores *overrides*, not full config). */
export function setAgentSkillConfig(
  agentId: string,
  skillName: string,
  values: Record<string, unknown>,
): void {
  writeConfigFile(agentSkillConfigPath(agentId, skillName), values);
}

// ─── Resolved Config ──────────────────────────────────────────────────────────

export type ConfigSource = 'global' | 'agent' | 'default';

export interface ResolvedSkillConfig {
  /** Merged config values (agent overrides global, global overrides defaults) */
  values: Record<string, unknown>;
  /**
   * Source map: for each key in `values`, indicates where the value came from.
   * Keys present only via schema defaults are marked 'default'.
   */
  sources: Record<string, ConfigSource>;
}

/**
 * Resolve the effective config for a skill, merging layers in precedence order.
 *
 * @param skillName  Skill identifier
 * @param agentId    Optional — if provided, per-agent overrides are applied on top.
 * @param schema     Optional — if provided, schema defaults are applied as the base.
 */
export function resolveSkillConfig(
  skillName: string,
  agentId?: string | null,
  schema?: SkillUiSchema,
): ResolvedSkillConfig {
  const values: Record<string, unknown> = {};
  const sources: Record<string, ConfigSource> = {};

  // Layer 0: schema defaults
  if (schema) {
    for (const field of schema.fields) {
      if (field.type === 'link' || field.type === 'action') continue;
      if (field.default !== undefined) {
        values[field.key] = field.default;
        sources[field.key] = 'default';
      }
    }
  }

  // Layer 1: global config
  const globalConfig = getGlobalSkillConfig(skillName);
  for (const [k, v] of Object.entries(globalConfig)) {
    values[k] = v;
    sources[k] = 'global';
  }

  // Layer 2: per-agent config (highest priority)
  if (agentId) {
    const agentConfig = getAgentSkillConfig(agentId, skillName);
    for (const [k, v] of Object.entries(agentConfig)) {
      values[k] = v;
      sources[k] = 'agent';
    }
  }

  return { values, sources };
}

// ─── Validated Save ───────────────────────────────────────────────────────────

export interface SaveSkillConfigResult {
  success: boolean;
  /** Validation errors keyed by field name */
  validationErrors: Record<string, string>;
}

/**
 * Validate and save skill config for a given scope.
 * Returns validation errors without writing if any values are invalid.
 */
export function saveSkillConfig(
  skillName: string,
  scope: 'global' | 'agent',
  agentId: string | null,
  values: Record<string, unknown>,
  schema?: SkillUiSchema,
): SaveSkillConfigResult {
  if (schema) {
    const validationErrors = validateUiConfig(schema, values);
    if (Object.keys(validationErrors).length > 0) {
      return { success: false, validationErrors };
    }
  }

  if (scope === 'agent') {
    if (!agentId) {
      return {
        success: false,
        validationErrors: { _scope: 'Agent scope requires a valid agentId' },
      };
    }
    setAgentSkillConfig(agentId, skillName, values);
  } else {
    setGlobalSkillConfig(skillName, values);
  }

  return { success: true, validationErrors: {} };
}
