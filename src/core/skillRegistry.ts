/**
 * skillRegistry.ts — Runtime registry of loaded skills.
 * Supports per-agent enable/disable and verification status checks.
 */

import { SkillDefinition, VerificationRecord, VerificationStatus, SkillInvokeInput, SkillInvokeResult } from '../skills/skillTypes';
import * as os from 'os';
import { discoverSkills } from '../skills/skillLoader';
import { pullSkillUpdates, syncRemoteSkillsRepo } from '../skills/skillVerifier';
import { loadGlobalConfig, loadAgentConfig } from './config';
import { getToolCallTracker } from './toolCallTracker';
import { localSkillsDir, userSkillsDir } from './pinsrPaths';
import { invokeSkillSubprocess } from '../skills/skillExecutor';
import { AgentConfig } from './config';
import { getSystemLogger } from './logging';

export class SkillRegistry {
  private skills = new Map<string, SkillDefinition>();
  // Map skill 'name' -> primary key (contributor/name or name) to resolve plain-name lookups
  private nameIndex = new Map<string, string>();
  private verificationRecords = new Map<string, VerificationRecord>();

  /** Load all skills from available skill directories.
   * Optional `agentId` makes the loader include agent-specific skills with higher precedence.
   */
  async loadSkills(agentId?: string): Promise<void> {
    const logger = getSystemLogger();
    this.skills.clear();
    this.nameIndex.clear();
    // If this is a fresh project (no local skills), attempt to sync remote default skills
    try {
      // Check the user's skills directory (~/.pinsrAI/skills) to decide if we need to pull remote pinsr skills
      const localDir = userSkillsDir();
      let hasLocal = false;
      try {
        const entries = require('fs').readdirSync(localDir, { withFileTypes: true });
        hasLocal = entries.some((e: any) => e.isDirectory());
      } catch {
        hasLocal = false;
      }

      // Decide whether to sync remote pinsr skills:
      // - Always sync if local ./skills is empty (fresh project)
      // - Otherwise only sync when verification.autoUpdate is enabled
      const config = loadGlobalConfig();
      const shouldAutoUpdate = !!(config?.verification && config.verification.enabled && config.verification.autoUpdate);
      if (!hasLocal || shouldAutoUpdate) {
        try {
          await syncRemoteSkillsRepo();
          try {
            await pullSkillUpdates();
          } catch (e) {
            logger.debug(`pullSkillUpdates failed: ${e}`);
          }
        } catch (e) {
          logger.debug(`Remote skill sync failed: ${e}`);
        }
      }
    } catch (err) {
      logger.debug(`Checking for fresh skills dir failed: ${err}`);
    }

    const discovered = discoverSkills(agentId);
    for (const skill of discovered) {
      const key = skill.metadata.contributor ? `${skill.metadata.contributor}/${skill.metadata.name}` : skill.metadata.name;
      // Always store by contributor/name key to allow multiple contributors with same skill name.
      this.skills.set(key, skill);
      // For plain-name lookups, keep the first-seen (highest-precedence) skill.
      if (!this.nameIndex.has(skill.metadata.name)) {
        this.nameIndex.set(skill.metadata.name, key);
      }
    }
    logger.info(`Skill registry loaded ${this.skills.size} skills`);
  }

  /** Get a skill by name. */
  get(nameOrKey: string): SkillDefinition | undefined {
    // If caller provided the full contributor/name key, return directly
    if (this.skills.has(nameOrKey)) return this.skills.get(nameOrKey);

    // If caller provided plain name, resolve to primary key
    const mapped = this.nameIndex.get(nameOrKey);
    if (mapped) return this.skills.get(mapped);

    // Fallback: search for a skill whose metadata.name matches
    for (const s of this.skills.values()) {
      if (s.metadata.name === nameOrKey) return s;
    }
    return undefined;
  }

  /** List all skills. */
  listAll(): SkillDefinition[] {
    return Array.from(this.skills.values());
  }

  /** List valid skills only. */
  listValid(): SkillDefinition[] {
    return this.listAll().filter((s) => s.valid);
  }

  /**
   * Get skills enabled for a specific agent.
   * If enabledSkills includes '*', all skills are enabled except those in disabledSkills.
   */
  getEnabledSkills(agentConfig: AgentConfig): SkillDefinition[] {
    const all = this.listValid();

    if (agentConfig.enabledSkills.includes('*')) {
      return all.filter((s) => !agentConfig.disabledSkills.includes(s.metadata.name));
    }

    return all.filter((s) => agentConfig.enabledSkills.includes(s.metadata.name));
  }

  /** Check if a skill is allowed to execute (not quarantined). */
  isSkillAllowed(skillName: string, agentId: string): { allowed: boolean; reason: string } {
    const record = this.verificationRecords.get(`${agentId}:${skillName}`);
    if (!record) {
      return { allowed: true, reason: 'No verification record — allow by default if verification is disabled' };
    }
    if (record.status === 'quarantined') {
      return { allowed: false, reason: 'Skill is quarantined' };
    }
    if (record.status === 'verified' || record.status === 'trusted') {
      return { allowed: true, reason: `Skill is ${record.status}` };
    }
    if (record.userDecision === 'always-allow') {
      return { allowed: true, reason: 'User set always-allow' };
    }
    // Unverified — needs user prompt
    return { allowed: false, reason: 'Skill is unverified — user prompt required' };
  }

  /** Set verification record for a skill+agent pair. */
  setVerification(agentId: string, record: VerificationRecord): void {
    this.verificationRecords.set(`${agentId}:${record.skillName}`, record);
  }

  /** Get verification record for a skill+agent pair. */
  getVerification(agentId: string, skillName: string): VerificationRecord | undefined {
    return this.verificationRecords.get(`${agentId}:${skillName}`);
  }

  /** Update user decision for a skill (allow-once, always-allow, quarantine). */
  setUserDecision(
    agentId: string,
    skillName: string,
    decision: 'allow-once' | 'always-allow' | 'quarantine',
  ): void {
    const key = `${agentId}:${skillName}`;
    const existing = this.verificationRecords.get(key);
    if (existing) {
      existing.userDecision = decision;
      if (decision === 'quarantine') {
        existing.status = 'quarantined';
      } else if (decision === 'always-allow') {
        existing.status = 'trusted';
      }
    }
  }

  /**
   * Invoke a skill by name using the PinsrAI subprocess protocol.
   * Checks per-agent enable/disable, verification, then executes.
   */
  async invokeSkill(
    agentId: string,
    skillName: string,
    action: string,
    params: Record<string, any>,
    options?: { cwd?: string; timeoutMs?: number; force?: boolean },
  ): Promise<SkillInvokeResult> {
    const logger = getSystemLogger();
    const skill = this.get(skillName);

    if (!skill) {
      return {
        success: false,
        output: null,
        error: `Skill "${skillName}" not found in registry`,
        metadata: {},
      };
    }

    if (!skill.valid) {
      return {
        success: false,
        output: null,
        error: `Skill "${skillName}" has validation errors: ${skill.validationErrors.join('; ')}`,
        metadata: {},
      };
    }

    if (!skill.metadata.requiresCode || !skill.metadata.entrypoint) {
      return {
        success: false,
        output: null,
        error: `Skill "${skillName}" does not have an executable entrypoint`,
        metadata: {},
      };
    }

    // Resolve canonical skill key (contributor/name) and use it for verification checks
    const canonicalSkillKey = skill.metadata.contributor ? `${skill.metadata.contributor}/${skill.metadata.name}` : skill.metadata.name;
    // Check if skill is allowed
    const allowed = this.isSkillAllowed(canonicalSkillKey, agentId);
    if (!allowed.allowed) {
      return {
        success: false,
        output: null,
        error: `Skill blocked: ${allowed.reason}`,
        metadata: { verificationRequired: true },
      };
    }

    const input: SkillInvokeInput = {
      action,
      params,
      context: {
        agentId,
        cwd: options?.cwd || process.cwd(),
        system: {
          platform: process.platform,
          type: os.type(),
          release: os.release(),
          arch: os.arch(),
        },
      },
    };

    logger.info(`Invoking skill: ${canonicalSkillKey} (requested as ${skillName}) action=${action} agent=${agentId}`);
    const startTime = Date.now();
    const tracker = getToolCallTracker();
    // Enforce tool-call budgets (per-agent) unless caller forces the invocation.
    if (!options?.force) {
      const can = tracker.canInvoke(agentId);
      if (!can.allowed) {
        logger.warn(`Tool call denied for agent ${agentId}: ${can.reason}`);
        return {
          success: false,
          output: null,
          error: `Tool call denied: ${can.reason}`,
          metadata: { durationMs: Date.now() - startTime, toolLimitReached: true, reason: can.reason },
        };
      }
    }

    // Perform the invocation and count it. If forced, still increment the counter.
    try {
      try {
        tracker.increment(agentId);
      } catch {}
      const result = await invokeSkillSubprocess(skill, input, options?.timeoutMs || 30000);
      logger.info(
        `Skill ${canonicalSkillKey} completed: success=${result.success} duration=${Date.now() - startTime}ms`,
      );
      return result;
    } catch (err) {
      logger.error(`Skill ${skillName} invocation failed: ${err}`);
      return {
        success: false,
        output: null,
        error: `Invocation failed: ${err}`,
        metadata: { durationMs: Date.now() - startTime },
      };
    }
  }
}

/** Singleton skill registry */
let _registry: SkillRegistry | null = null;

export function getSkillRegistry(): SkillRegistry {
  if (!_registry) {
    _registry = new SkillRegistry();
  }
  return _registry;
}
