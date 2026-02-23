/**
 * skillTypes.ts — Type definitions for the skill system.
 */

import type { SkillUiSchema } from './skillUiSchema';

export interface SkillMetadata {
  /** Unique skill name (derived from frontmatter or folder name) */
  name: string;
  /** Contributor/owner of the skill (used for repo pathing) */
  contributor: string;
  /** Semantic version */
  version: string;
  /** Human-readable description */
  description: string;
  /** Whether the skill requires an associated code file */
  requiresCode: boolean;
  /** Entrypoint script (relative to skill folder) */
  entrypoint?: string;
  /** Language/runtime for the entrypoint */
  language?: string;
  /** Required permissions (informational / future enforcement) */
  permissions: string[];
  /** LLM model override for this skill */
  llmModel?: string;
  /** Searchable tags */
  tags: string[];
}

export interface SkillDefinition {
  /** Parsed metadata from frontmatter */
  metadata: SkillMetadata;
  /** The markdown prompt body (everything after frontmatter) */
  prompt: string;
  /** Absolute path to the skill folder */
  folderPath: string;
  /** Absolute path to skill.md */
  skillMdPath: string;
  /** Whether all required files are present and valid */
  valid: boolean;
  /** Validation errors, if any */
  validationErrors: string[];
  /**
   * Declarative UI schema parsed from the skill's `ui` frontmatter section.
   * Undefined if the skill did not declare a `ui` section (backwards-compat).
   */
  uiSchema?: SkillUiSchema;
}

export type VerificationStatus = 'verified' | 'unverified' | 'quarantined' | 'trusted';

export interface VerificationRecord {
  skillName: string;
  localHash: string;
  remoteHash: string | null;
  status: VerificationStatus;
  /** User's choice: 'allow-once' | 'always-allow' | 'quarantine' */
  userDecision?: 'allow-once' | 'always-allow' | 'quarantine';
  lastChecked: string; // ISO date
}

export interface SkillExecutionResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  error?: string;
}

/** Input for the PinsrAI subprocess protocol (v2). */
export interface SkillInvokeInput {
  action: string;
  params: Record<string, any>;
  context: {
    agentId: string;
    cwd: string;
    /** Optional system information about the host running the agent */
    system?: {
      platform: string; // process.platform (e.g. 'win32', 'linux', 'darwin')
      type?: string; // os.type()
      release?: string; // os.release()
      arch?: string; // os.arch()
    };
  };
}

/** Structured result from the PinsrAI subprocess protocol (v2). */
export interface SkillInvokeResult {
  success: boolean;
  output: any;
  error: string | null;
  metadata: Record<string, any>;
}
