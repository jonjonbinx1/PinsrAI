/**
 * pinsrPaths.ts — Centralized path resolution for all ~/.pinsrAI directories.
 * All user-facing data lives under the home directory, not in the project repo.
 */

import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

const PINSR_ROOT_DIR = '.pinsrAI';

/** Root of all PinsrAI user data: ~/.pinsrAI */
export function pinsrRoot(): string {
  return path.join(os.homedir(), PINSR_ROOT_DIR);
}

/** ~/.pinsrAI/global-config.yaml */
export function globalConfigPath(): string {
  return path.join(pinsrRoot(), 'global-config.yaml');
}

/** ~/.pinsrAI/agents/ */
export function agentsRoot(): string {
  return path.join(pinsrRoot(), 'agents');
}

/** ~/.pinsrAI/agents/<agentId>/ */
export function agentDir(agentId: string): string {
  return path.join(agentsRoot(), agentId);
}

/** ~/.pinsrAI/agents/<agentId>/SOUL.md */
export function agentSoulPath(agentId: string): string {
  return path.join(agentDir(agentId), 'SOUL.md');
}

/** ~/.pinsrAI/agents/<agentId>/config.yaml */
export function agentConfigPath(agentId: string): string {
  return path.join(agentDir(agentId), 'config.yaml');
}

/** ~/.pinsrAI/agents/<agentId>/state.json */
export function agentStatePath(agentId: string): string {
  return path.join(agentDir(agentId), 'state.json');
}

/** ~/.pinsrAI/agents/<agentId>/verification/ */
export function agentVerificationDir(agentId: string): string {
  return path.join(agentDir(agentId), 'verification');
}

/** ~/.pinsrAI/agents/<agentId>/verification/<skillName>.json */
export function agentVerificationPath(agentId: string, skillName: string): string {
  return path.join(agentVerificationDir(agentId), `${skillName}.json`);
}

/** ~/.pinsrAI/agents/<agentId>/logs/ */
export function agentLogsDir(agentId: string): string {
  return path.join(agentDir(agentId), 'logs');
}

/** ~/.pinsrAI/providers/ */
export function providersDir(): string {
  return path.join(pinsrRoot(), 'providers');
}

/** ~/.pinsrAI/secrets/ */
export function secretsDir(): string {
  return path.join(pinsrRoot(), 'secrets');
}

/** ~/.pinsrAI/agents/<agentId>/logs/skills/ */
export function agentSkillLogsDir(agentId: string): string {
  return path.join(agentLogsDir(agentId), 'skills');
}

/** ~/.pinsrAI/cache/skills-remote/ — cloned remote skills repo */
export function skillsRemoteCacheDir(): string {
  return path.join(pinsrRoot(), 'cache', 'skills-remote');
}

/** ~/.pinsrAI/skill-config/ — global per-skill UI config directory */
export function globalSkillConfigDir(): string {
  return path.join(pinsrRoot(), 'skill-config');
}

/** ~/.pinsrAI/agents/<agentId>/skill-config/ — per-agent per-skill UI config directory */
export function agentSkillConfigDir(agentId: string): string {
  return path.join(agentDir(agentId), 'skill-config');
}

/** Project-local /skills/ directory */
export function localSkillsDir(): string {
  return path.join(process.cwd(), 'skills');
}

/** ~/.pinsrAI/skills/ — user-managed skills directory */
export function userSkillsDir(): string {
  return path.join(pinsrRoot(), 'skills');
}

/** ~/.pinsrAI/agents/<agentId>/skills/ — agent-specific skills */
export function agentSkillsDir(agentId: string): string {
  return path.join(agentDir(agentId), 'skills');
}

/**
 * Ensure a directory exists, creating it recursively if needed.
 */
export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/**
 * Ensure all base PinsrAI directories exist.
 */
export function ensureBaseDirs(): void {
  ensureDir(pinsrRoot());
  ensureDir(agentsRoot());
  ensureDir(providersDir());
  ensureDir(secretsDir());
  ensureDir(path.join(pinsrRoot(), 'cache'));
  ensureDir(globalSkillConfigDir());
}

/**
 * Ensure all directories for a specific agent exist.
 */
export function ensureAgentDirs(agentId: string): void {
  ensureDir(agentDir(agentId));
  ensureDir(agentVerificationDir(agentId));
  ensureDir(agentLogsDir(agentId));
  ensureDir(agentSkillLogsDir(agentId));
}
