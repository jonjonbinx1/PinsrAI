/**
 * skillExecutor.ts — Executes skill entrypoint scripts as subprocesses.
 * Uses a JSON-lines protocol over stdin/stdout for structured communication.
 */

import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import { SkillDefinition, SkillExecutionResult } from '../skills/skillTypes';
import { getSystemLogger } from './logging';

/** Input passed to a skill subprocess via stdin */
export interface SkillInput {
  /** The user's message or task */
  message: string;
  /** Additional context (e.g., conversation history, metadata) */
  context?: Record<string, any>;
}

/**
 * Resolve the command and args for a given skill language/runtime.
 */
function resolveRuntime(
  skill: SkillDefinition,
): { command: string; args: string[] } {
  const entrypoint = path.join(skill.folderPath, skill.metadata.entrypoint!);
  const language = (skill.metadata.language || 'node').toLowerCase();

  switch (language) {
    case 'node':
    case 'nodejs':
    case 'javascript':
      return { command: 'node', args: [entrypoint] };
    case 'python':
    case 'python3':
      return { command: 'python', args: [entrypoint] };
    case 'ts':
    case 'typescript':
      return { command: 'npx', args: ['ts-node', entrypoint] };
    case 'bash':
    case 'sh':
      return { command: 'bash', args: [entrypoint] };
    default:
      return { command: language, args: [entrypoint] };
  }
}

/**
 * Execute a skill's entrypoint as a subprocess.
 * Sends input as a JSON line to stdin, collects stdout/stderr.
 */
export async function executeSkill(
  skill: SkillDefinition,
  input: SkillInput,
  timeoutMs: number = 30000,
): Promise<SkillExecutionResult> {
  const logger = getSystemLogger();

  if (!skill.metadata.requiresCode || !skill.metadata.entrypoint) {
    return {
      success: true,
      stdout: '',
      stderr: '',
      exitCode: 0,
      durationMs: 0,
      error: 'Skill does not require code execution',
    };
  }

  const { command, args } = resolveRuntime(skill);
  const startTime = Date.now();

  return new Promise<SkillExecutionResult>((resolve) => {
    let child: ChildProcess;
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;

    const finish = (exitCode: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      resolve({
        success: exitCode === 0 && !error,
        stdout: stdoutBuf,
        stderr: stderrBuf,
        exitCode,
        durationMs: Date.now() - startTime,
        error,
      });
    };

    try {
      const envVars: Record<string, string | undefined> = {
        ...process.env,
        PINSR_SKILL_DIR: skill.folderPath,
      };

      if (input && input.context && typeof input.context === 'object') {
        envVars.PINSR_AGENT_ID = String(input.context.agentId || '');
        envVars.PINSR_WORKSPACE = String((input.context.cwd) || '');
        const sys = (input.context as any).system;
        if (sys) {
          if (sys.platform) envVars.PINSR_AGENT_PLATFORM = sys.platform;
          if (sys.type) envVars.PINSR_AGENT_OS_TYPE = sys.type;
          if (sys.release) envVars.PINSR_AGENT_OS_RELEASE = sys.release;
          if (sys.arch) envVars.PINSR_AGENT_ARCH = sys.arch;
        }
      }

      child = spawn(command, args, {
        cwd: skill.folderPath,
        env: envVars,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
      });
    } catch (err) {
      finish(null, `Failed to spawn: ${err}`);
      return;
    }

    // Set timeout
    const timer = setTimeout(() => {
      logger.warn(`Skill ${skill.metadata.name} timed out after ${timeoutMs}ms`);
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 2000);
      finish(null, `Timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString();
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString();
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      finish(null, `Process error: ${err.message}`);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code);
    });

    // Send input as JSON line to stdin
    try {
      const inputJson = JSON.stringify(input) + '\n';
      child.stdin?.write(inputJson, () => {
        child.stdin?.end();
      });
    } catch (err) {
      logger.warn(`Failed to write to skill stdin: ${err}`);
      // Don't fail — skill might not need stdin
    }
  });
}

/**
 * Execute a skill that is prompt-only (no code entrypoint).
 * Returns the prompt text for the LLM to use.
 */
export function getSkillPrompt(skill: SkillDefinition): string {
  return skill.prompt;
}
