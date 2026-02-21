#!/usr/bin/env node
'use strict';

/**
 * test-skill-invoke.js — Demo script invoking each PinsrAI skill.
 *
 * Usage:
 *   node scripts/test-skill-invoke.js [--agent <id>] [--skill <name>] [--action <action>] [--params '<json>']
 *
 * Examples:
 *   node scripts/test-skill-invoke.js --skill fs-skill --action readFile --params '{"path":"README.md"}'
 *   node scripts/test-skill-invoke.js --skill shell-skill --action exec --params '{"cmd":"echo hello"}'
 *   node scripts/test-skill-invoke.js --skill web-search --action search --params '{"query":"Node.js 22"}'
 *   node scripts/test-skill-invoke.js --skill code-runner --action run --params '{"code":"2+2"}'
 *   node scripts/test-skill-invoke.js --skill editor-skill --action applyPatch --params '{"patch":"--- a/test.txt\\n+++ b/test.txt\\n@@ -1 +1 @@\\n-hello\\n+world","confirm":false}'
 *   node scripts/test-skill-invoke.js --all   # Run all demo invocations
 */

const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SKILLS_DIR = path.join(PROJECT_ROOT, 'skills');
const DEFAULT_AGENT = 'test-agent';

// ─── Argument parsing ───────────────────────────────────────────────────────

function parseArgs() {
  const args = process.argv.slice(2);
  const result = { agent: DEFAULT_AGENT, skill: null, action: null, params: '{}', all: false };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--agent': result.agent = args[++i]; break;
      case '--skill': result.skill = args[++i]; break;
      case '--action': result.action = args[++i]; break;
      case '--params': result.params = args[++i]; break;
      case '--all': result.all = true; break;
      case '--help':
        console.log(`
Usage: node scripts/test-skill-invoke.js [options]

Options:
  --agent <id>       Agent ID (default: test-agent)
  --skill <name>     Skill to invoke
  --action <action>  Action to perform
  --params '<json>'  JSON params string
  --all              Run all demo invocations
  --help             Show this help
`);
        process.exit(0);
    }
  }

  return result;
}

// ─── Skill invocation ───────────────────────────────────────────────────────

function invokeSkill(skillName, action, params, agentId, cwd) {
  return new Promise((resolve, reject) => {
    const skillDir = path.join(SKILLS_DIR, skillName);
    const runJs = path.join(skillDir, 'run.js');

    if (!fs.existsSync(runJs)) {
      return reject(new Error(`Skill entrypoint not found: ${runJs}`));
    }

    const input = {
      action,
      params: typeof params === 'string' ? JSON.parse(params) : params,
      context: { agentId, cwd: cwd || PROJECT_ROOT },
    };

    const child = spawn('node', [runJs], {
      cwd: skillDir,
      env: {
        ...process.env,
        PINSR_SKILL_DIR: skillDir,
        PINSR_AGENT_ID: agentId,
        PINSR_WORKSPACE: cwd || PROJECT_ROOT,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      reject(new Error('Skill invocation timed out (30s)'));
    }, 30000);

    child.on('close', (code) => {
      clearTimeout(timer);

      // Parse last JSON line
      let result = null;
      const lines = stdout.trim().split('\n').filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          result = JSON.parse(lines[i]);
          break;
        } catch { continue; }
      }

      resolve({ result, stdout, stderr, exitCode: code });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    // Write input
    child.stdin.write(JSON.stringify(input) + '\n');
    child.stdin.end();
  });
}

// ─── Demo invocations ───────────────────────────────────────────────────────

const DEMO_INVOCATIONS = [
  {
    name: 'fs-skill: readFile',
    skill: 'fs-skill',
    action: 'readFile',
    params: { path: 'README.md', encoding: 'utf8' },
  },
  {
    name: 'fs-skill: listDirectory',
    skill: 'fs-skill',
    action: 'listDirectory',
    params: { path: '.' },
  },
  {
    name: 'fs-skill: stat',
    skill: 'fs-skill',
    action: 'stat',
    params: { path: 'package.json' },
  },
  {
    name: 'shell-skill: exec echo',
    skill: 'shell-skill',
    action: 'exec',
    params: { cmd: process.platform === 'win32' ? 'echo hello world' : 'echo hello world', timeoutMs: 5000 },
  },
  {
    name: 'shell-skill: exec node version',
    skill: 'shell-skill',
    action: 'exec',
    params: { cmd: 'node --version', timeoutMs: 5000 },
  },
  {
    name: 'web-search: search',
    skill: 'web-search',
    action: 'search',
    params: { query: 'Node.js 22 new features', limit: 3 },
  },
  {
    name: 'code-runner: simple expression',
    skill: 'code-runner',
    action: 'run',
    params: { language: 'js', code: 'const result = [1,2,3,4,5].reduce((a,b) => a+b, 0); console.log("Sum:", result); result;', timeoutMs: 5000 },
  },
  {
    name: 'code-runner: fibonacci',
    skill: 'code-runner',
    action: 'run',
    params: { language: 'js', code: 'const fib = n => n <= 1 ? n : fib(n-1) + fib(n-2); fib(10);', timeoutMs: 5000 },
  },
  {
    name: 'editor-skill: dry-run git-diff',
    skill: 'editor-skill',
    action: 'applyPatch',
    params: {
      patch: '--- a/test-dummy.txt\n+++ b/test-dummy.txt\n@@ -1,3 +1,3 @@\n line1\n-old line\n+new line\n line3',
      format: 'git-diff',
      confirm: false,
    },
  },
];

// ─── Mask secrets in output ─────────────────────────────────────────────────

function maskSecrets(str) {
  if (typeof str !== 'string') str = JSON.stringify(str, null, 2);
  // Mask anything that looks like an API key
  return str
    .replace(/("apiKey"\s*:\s*")[^"]+(")/gi, '$1***MASKED***$2')
    .replace(/(tvly-)[a-zA-Z0-9]+/g, '$1***MASKED***')
    .replace(/(sk-)[a-zA-Z0-9]+/g, '$1***MASKED***');
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function runSingle(opts) {
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`Invoking: ${opts.skill} → ${opts.action}`);
  console.log(`Params: ${JSON.stringify(typeof opts.params === 'string' ? JSON.parse(opts.params) : opts.params)}`);
  console.log(`Agent: ${opts.agent}`);
  console.log('─'.repeat(60));

  try {
    const { result, stderr, exitCode } = await invokeSkill(
      opts.skill,
      opts.action,
      opts.params,
      opts.agent,
      PROJECT_ROOT,
    );

    if (result) {
      console.log(`\nResult (exit code ${exitCode}):`);
      console.log(maskSecrets(JSON.stringify(result, null, 2)));
    } else {
      console.log(`\nNo JSON output parsed. Exit code: ${exitCode}`);
    }

    if (stderr) {
      console.log(`\nStderr: ${stderr.substring(0, 500)}`);
    }

    return { success: result?.success ?? false, skill: opts.skill, action: opts.action };
  } catch (err) {
    console.error(`\nError: ${err.message}`);
    return { success: false, skill: opts.skill, action: opts.action, error: err.message };
  }
}

async function runAll(agentId) {
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║          PinsrAI Skill Integration Test Suite               ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log(`Agent: ${agentId}`);
  console.log(`Skills dir: ${SKILLS_DIR}`);
  console.log(`Project root: ${PROJECT_ROOT}`);

  const results = [];

  for (const demo of DEMO_INVOCATIONS) {
    const result = await runSingle({
      agent: agentId,
      skill: demo.skill,
      action: demo.action,
      params: demo.params,
    });
    results.push({ ...result, name: demo.name });
  }

  // Summary
  console.log(`\n${'═'.repeat(60)}`);
  console.log('SUMMARY');
  console.log('═'.repeat(60));

  let passed = 0;
  let failed = 0;

  for (const r of results) {
    const icon = r.success ? '✓' : '✗';
    const status = r.success ? 'PASS' : 'FAIL';
    console.log(`  ${icon} [${status}] ${r.name}`);
    if (r.success) passed++;
    else failed++;
  }

  console.log(`\nTotal: ${results.length} | Passed: ${passed} | Failed: ${failed}`);
  console.log('═'.repeat(60));

  // Exit with failure code if any failed (excluding web-search which may fail without API key)
  const criticalFailures = results.filter(r =>
    !r.success && r.skill !== 'web-search'
  );
  process.exit(criticalFailures.length > 0 ? 1 : 0);
}

async function main() {
  const opts = parseArgs();

  if (opts.all) {
    await runAll(opts.agent);
  } else if (opts.skill && opts.action) {
    await runSingle(opts);
  } else {
    console.log('Usage: node scripts/test-skill-invoke.js --all');
    console.log('       node scripts/test-skill-invoke.js --skill <name> --action <action> --params \'<json>\'');
    console.log('\nRun with --help for more options.');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
