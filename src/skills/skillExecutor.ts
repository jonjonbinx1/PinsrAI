/**
 * skillExecutor.ts — PinsrAI subprocess protocol executor.
 *
 * Spawns skill subprocesses, writes JSON to stdin, parses JSON from stdout.
 * Enforces timeouts and captures exit codes.
 *
 * Protocol:
 *   Input:  { "action": "...", "params": {...}, "context": { "agentId": "...", "cwd": "..." } }
 *   Output: { "success": true, "output": {...}, "error": null, "metadata": { "durationMs": 123 } }
 */

import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';
import { SkillDefinition, SkillInvokeInput, SkillInvokeResult } from './skillTypes';
import { getSystemLogger } from '../core/logging';

/**
 * Resolve the command and args for a given skill language/runtime.
 */
function resolveRuntime(skill: SkillDefinition): { command: string; args: string[] } {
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
    default:
      return { command: language, args: [entrypoint] };
  }
}

/**
 * Invoke a skill subprocess using the PinsrAI subprocess protocol.
 * Writes JSON input to stdin, reads JSON output from stdout.
 * Enforces timeout and returns structured result.
 */
export async function invokeSkillSubprocess(
  skill: SkillDefinition,
  input: SkillInvokeInput,
  timeoutMs: number = 30000,
): Promise<SkillInvokeResult> {
  const logger = getSystemLogger();

  if (!skill.metadata.requiresCode || !skill.metadata.entrypoint) {
    return {
      success: false,
      output: null,
      error: 'Skill does not have an executable entrypoint',
      metadata: { durationMs: 0 },
    };
  }

  const { command, args } = resolveRuntime(skill);
  const startTime = Date.now();

  return new Promise<SkillInvokeResult>((resolve) => {
    let child: ChildProcess;
    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;

    const finish = (result: SkillInvokeResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      const envVars: Record<string, string | undefined> = {
        ...process.env,
        PINSR_SKILL_DIR: skill.folderPath,
        PINSR_AGENT_ID: input.context.agentId,
        PINSR_WORKSPACE: input.context.cwd,
      };

      if (input.context.system) {
        envVars.PINSR_AGENT_PLATFORM = input.context.system.platform;
        if (input.context.system.type) envVars.PINSR_AGENT_OS_TYPE = input.context.system.type;
        if (input.context.system.release) envVars.PINSR_AGENT_OS_RELEASE = input.context.system.release;
        if (input.context.system.arch) envVars.PINSR_AGENT_ARCH = input.context.system.arch;
      }

      child = spawn(command, args, {
        cwd: skill.folderPath,
        env: envVars,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
      });
    } catch (err) {
      finish({
        success: false,
        output: null,
        error: `Failed to spawn skill process: ${err}`,
        metadata: { durationMs: Date.now() - startTime },
      });
      return;
    }

    // Enforce timeout
    const timer = setTimeout(() => {
      logger.warn(`Skill ${skill.metadata.name} timed out after ${timeoutMs}ms`);
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }, 2000);
      finish({
        success: false,
        output: null,
        error: `Skill timed out after ${timeoutMs}ms`,
        metadata: { durationMs: timeoutMs, timedOut: true },
      });
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString();
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString();
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      finish({
        success: false,
        output: null,
        error: `Process error: ${err.message}`,
        metadata: { durationMs: Date.now() - startTime, stderr: stderrBuf },
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - startTime;

      try {
        // Find the last valid JSON object in stdout (JSON Lines protocol)
        const lines = stdoutBuf.trim().split('\n').filter((l) => l.trim());
        let parsed: any = null;

        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            parsed = JSON.parse(lines[i].trim());
            break;
          } catch {
            continue;
          }
        }

        if (parsed && typeof parsed === 'object') {
          // If skill returned the protocol format, use it directly
          if ('success' in parsed) {
            parsed.metadata = parsed.metadata || {};
            parsed.metadata.durationMs = durationMs;
            parsed.metadata.exitCode = code;
            if (stderrBuf) parsed.metadata.stderr = stderrBuf;
            finish(parsed);
          } else {
            // Wrap raw JSON output in protocol format
            finish({
              success: code === 0,
              output: parsed,
              error: code !== 0 ? stderrBuf || `Process exited with code ${code}` : null,
              metadata: { durationMs, exitCode: code, stderr: stderrBuf || undefined },
            });
          }
        } else {
          // Raw text output
          finish({
            success: code === 0,
            output: stdoutBuf,
            error: code !== 0 ? stderrBuf || `Process exited with code ${code}` : null,
            metadata: { durationMs, exitCode: code, stderr: stderrBuf || undefined },
          });
        }
      } catch {
        finish({
          success: code === 0,
          output: stdoutBuf,
          error: code !== 0 ? stderrBuf || `Process exited with code ${code}` : null,
          metadata: { durationMs, exitCode: code, stderr: stderrBuf || undefined },
        });
      }
    });

    // Send input as JSON line to stdin
    try {
      const inputJson = JSON.stringify(input) + '\n';
      child.stdin?.write(inputJson, () => {
        child.stdin?.end();
      });
    } catch (err) {
      logger.warn(`Failed to write to skill stdin: ${err}`);
    }
  });
}
