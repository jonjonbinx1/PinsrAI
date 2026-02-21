/**
 * skillRegistry.ts — Runtime registry of loaded skills.
 * Supports per-agent enable/disable and verification status checks.
 */

import { SkillDefinition, VerificationRecord, VerificationStatus, SkillInvokeInput, SkillInvokeResult } from '../skills/skillTypes';
import * as os from 'os';
import { discoverSkills } from '../skills/skillLoader';
import { invokeSkillSubprocess } from '../skills/skillExecutor';
import { AgentConfig } from './config';
import { getSystemLogger } from './logging';

export class SkillRegistry {
  private skills = new Map<string, SkillDefinition>();
  private verificationRecords = new Map<string, VerificationRecord>();

  /** Load all skills from available skill directories.
   * Optional `agentId` makes the loader include agent-specific skills with higher precedence.
   */
  loadSkills(agentId?: string): void {
    const logger = getSystemLogger();
    this.skills.clear();
    const discovered = discoverSkills(agentId);
    for (const skill of discovered) {
      this.skills.set(skill.metadata.name, skill);
    }
    logger.info(`Skill registry loaded ${this.skills.size} skills`);
  }

  /** Get a skill by name. */
  get(name: string): SkillDefinition | undefined {
    return this.skills.get(name);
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
    options?: { cwd?: string; timeoutMs?: number },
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

    // Check if skill is allowed
    const allowed = this.isSkillAllowed(skillName, agentId);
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

    logger.info(`Invoking skill: ${skillName} action=${action} agent=${agentId}`);
    const startTime = Date.now();

    try {
      const result = await invokeSkillSubprocess(skill, input, options?.timeoutMs || 30000);
      logger.info(
        `Skill ${skillName} completed: success=${result.success} duration=${Date.now() - startTime}ms`,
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
