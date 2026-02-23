/**
 * commands.ts — CLI command implementations.
 */

import { AgentManager } from '../core/agentManager';
import { loadGlobalConfig, saveGlobalConfig } from '../core/config';
import { initializeProviders } from '../core/llmRouter';
import { getSkillRegistry } from '../core/skillRegistry';
import { installBundledSkills, revertSkillToVersion } from '../skills/installer';
import { syncRemoteSkillsRepo, verifyAllSkills, pullSkillUpdates } from '../skills/skillVerifier';
import { ensureBaseDirs } from '../core/pinsrPaths';
import { getSystemLogger } from '../core/logging';
import * as readline from 'readline';
import * as fs from 'fs';
import { getSecretsManager } from '../core/secretsManager';
import { saveMemory, searchMemories, listMemories, forgetMemories } from '../core/memoryApi';
import { Visibility, SearchMode } from '../core/memoryTypes';

const manager = new AgentManager();

export async function initCommand(): Promise<void> {
  const logger = getSystemLogger();
  logger.info('Initializing PinsrAI...');
  ensureBaseDirs();
  await initializeProviders();
  // Ensure bundled skills are available in the user's skills directory.
  await installBundledSkills({ force: false });
  await getSkillRegistry().loadSkills();
  logger.info('PinsrAI initialized successfully.');
}

export async function listAgentsCommand(): Promise<void> {
  const agents = manager.discoverAgents();
  if (agents.length === 0) {
    console.log('No agents found. Create one with: pinsrai create-agent <name>');
    return;
  }
  console.log('\nAgents:');
  console.log('─'.repeat(60));
  for (const agent of agents) {
    console.log(`  ${agent.name} (${agent.id}) [${agent.status}]`);
    if (agent.description) console.log(`    ${agent.description}`);
  }
  console.log();
}

export async function createAgentCommand(name: string, description?: string): Promise<void> {
  const id = manager.createAgent(name, description || '');
  console.log(`Agent created: ${name} (${id})`);
  console.log(`Agent directory: ~/.pinsrAI/agents/${id}/`);
  console.log('Edit SOUL.md and config.yaml to customize your agent.');
}

export async function deleteAgentCommand(agentId: string): Promise<void> {
  await manager.deleteAgent(agentId);
  console.log(`Agent ${agentId} deleted.`);
}

export async function startAgentCommand(agentId: string): Promise<void> {
  await initializeProviders();
  // Install bundled skills to user's skills dir if missing, then load with agent-level precedence.
  await installBundledSkills({ force: false });
  await getSkillRegistry().loadSkills(agentId);
  const instance = await manager.startAgent(agentId);
  console.log(`Agent ${instance.getConfig().name} started.`);
}

export async function chatCommand(agentId: string): Promise<void> {
  await initializeProviders();
  await getSkillRegistry().loadSkills();

  const instance = await manager.startAgent(agentId);
  console.log(`\nChatting with ${instance.getConfig().name}. Type 'exit' to quit.\n`);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const prompt = (): void => {
    rl.question('You: ', async (input) => {
      const trimmed = input.trim();
      if (trimmed.toLowerCase() === 'exit') {
        await manager.stopAgent(agentId);
        rl.close();
        return;
      }
      if (!trimmed) {
        prompt();
        return;
      }

      try {
        const response = await instance.processMessage(trimmed);
        console.log(`\nAgent: ${response}\n`);
      } catch (err) {
        console.error(`Error: ${err}`);
      }
      prompt();
    });
  };

  prompt();
}

export async function syncSkillsCommand(): Promise<void> {
  console.log('Syncing remote skills repository...');
  try {
    await syncRemoteSkillsRepo();
    console.log('Remote skills repo synced.');
  } catch (err) {
    console.error(`Failed to sync: ${err}`);
  }
}

function askYesNo(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`${question} (y/N): `, (ans) => {
      rl.close();
      const ok = ans.trim().toLowerCase();
      resolve(ok === 'y' || ok === 'yes');
    });
  });
}

export async function installSkillsCommand(opts?: { force?: boolean; version?: string; yes?: boolean }): Promise<void> {
  const logger = getSystemLogger();
  console.log('Installing bundled skills to user skills directory...');

  if (opts?.force) {
    if (!opts?.yes) {
      console.log('Warning: --force will overwrite existing user skills. A backup will be created before overwrite.');
      const ok = await askYesNo('Do you want to continue?');
      if (!ok) {
        console.log('Aborted by user. No changes made.');
        return;
      }
    } else {
      logger.info('Auto-confirm enabled: proceeding with forced install');
    }
  }

  try {
    await installBundledSkills({ force: !!opts?.force, backup: true, version: opts?.version });
    console.log('Install complete.');
  } catch (err) {
    logger.error(`Failed to install bundled skills: ${err}`);
    console.error(`Failed to install: ${err}`);
  }
}

export async function revertSkillCommand(skillName: string, version: string): Promise<void> {
  const logger = getSystemLogger();
  console.log(`Reverting skill ${skillName} to version ${version}...`);
  try {
    const ok = await revertSkillToVersion(skillName, version);
    if (ok) console.log('Revert successful.');
    else console.log('Requested version not found in backups or bundled skills.');
  } catch (err) {
    logger.error(`Revert failed: ${err}`);
    console.error(`Revert failed: ${err}`);
  }
}

export async function verifySkillsCommand(): Promise<void> {
  console.log('Verifying local skills against remote...');
  try {
    await syncRemoteSkillsRepo();
    const results = verifyAllSkills();
    console.log('\nVerification Results:');
    console.log('─'.repeat(50));
    for (const [name, record] of results) {
      const icon = record.status === 'verified' ? '✓' : '✗';
      console.log(`  ${icon} ${name}: ${record.status}`);
    }
    console.log();
  } catch (err) {
    console.error(`Verification failed: ${err}`);
  }
}

export async function updateSkillsCommand(): Promise<void> {
  console.log('Checking for skill updates...');
  try {
    await syncRemoteSkillsRepo();
    const updated = await pullSkillUpdates();
    if (updated.length === 0) {
      console.log('All skills are up to date.');
    } else {
      console.log(`Updated skills: ${updated.join(', ')}`);
    }
  } catch (err) {
    console.error(`Update failed: ${err}`);
  }
}

export async function listSkillsCommand(): Promise<void> {
  await getSkillRegistry().loadSkills();
  const skills = getSkillRegistry().listAll();
  if (skills.length === 0) {
    console.log('No skills found in /skills/ directory.');
    return;
  }
  console.log('\nSkills:');
  console.log('─'.repeat(60));
  for (const skill of skills) {
    const status = skill.valid ? '✓' : '✗';
    const code = skill.metadata.requiresCode ? '[code]' : '[prompt]';
    console.log(`  ${status} ${skill.metadata.name} v${skill.metadata.version} ${code}`);
    console.log(`    ${skill.metadata.description}`);
    if (!skill.valid) {
      console.log(`    Errors: ${skill.validationErrors.join('; ')}`);
    }
  }
  console.log();
}

export async function showConfigCommand(): Promise<void> {
  const config = loadGlobalConfig();
  console.log('\nGlobal Configuration:');
  console.log('─'.repeat(50));
  console.log(JSON.stringify(config, null, 2));
  console.log();
}

// ─── Secrets CLI ──────────────────────────────────────────────────────────
export async function secretsListCommand(): Promise<void> {
  const mgr = getSecretsManager();
  const list = await mgr.list();
  if (!list || list.length === 0) {
    console.log('No secrets stored.');
    return;
  }
  console.log('\nStored secret providers:');
  for (const p of list) console.log(`  - ${p}`);
  console.log();
}

export async function secretsGetCommand(provider?: string): Promise<void> {
  if (!provider) {
    console.error('Usage: pinsrai secrets get <provider>');
    process.exit(1);
  }
  const mgr = getSecretsManager();
  const s = await mgr.get(provider);
  if (!s) {
    console.log(`No secret found for provider: ${provider}`);
    return;
  }
  console.log(JSON.stringify(s, null, 2));
}

export async function secretsSetCommand(provider?: string, jsonArg?: string, opts?: { file?: string }): Promise<void> {
  if (!provider) {
    console.error('Usage: pinsrai secrets set <provider> <json>   OR   pinsrai secrets set <provider> --file <path>');
    process.exit(1);
  }
  let payload: any = {};
  try {
    if (opts?.file) {
      const raw = fs.readFileSync(opts.file, 'utf-8');
      payload = JSON.parse(raw);
    } else if (jsonArg) {
      payload = JSON.parse(jsonArg);
    } else {
      console.error('Missing JSON payload. Provide JSON string or --file <path>');
      process.exit(1);
    }
  } catch (err) {
    console.error(`Failed to parse JSON payload: ${err}`);
    process.exit(1);
  }
  const mgr = getSecretsManager();
  await mgr.set(provider, payload);
  console.log(`Secret saved for provider: ${provider}`);
}

export async function secretsRemoveCommand(provider?: string): Promise<void> {
  if (!provider) {
    console.error('Usage: pinsrai secrets remove <provider>');
    process.exit(1);
  }
  const mgr = getSecretsManager();
  await mgr.remove(provider);
  console.log(`Secret removed for provider: ${provider}`);
}

// ─── Memory CLI ──────────────────────────────────────────────────────────────

export async function memorySaveCommand(
  agentId: string,
  opts: { content?: string; tags?: string; importance?: string; visibility?: string },
): Promise<void> {
  if (!agentId || !opts.content) {
    console.error('Usage: pinsrai memory save <agentId> --content "..." [--tags "a,b"] [--importance 0.8] [--visibility private]');
    process.exit(1);
  }

  const tags = opts.tags ? opts.tags.split(',').map((t) => t.trim()) : [];
  const importance = opts.importance ? parseFloat(opts.importance) : undefined;
  const visibility = (opts.visibility as Visibility) ?? 'private';

  try {
    const record = await saveMemory({
      agentId,
      content: opts.content,
      tags,
      importance,
      visibility,
    });
    console.log(`Memory saved: ${record.id}`);
    console.log(`  Tags: ${record.tags.join(', ') || '(none)'}`);
    console.log(`  Importance: ${record.importance}`);
    console.log(`  Visibility: ${record.visibility}`);
  } catch (err) {
    console.error(`Failed to save memory: ${err}`);
    process.exit(1);
  }
}

export async function memorySearchCommand(
  agentId: string,
  opts: { query?: string; tags?: string; mode?: string; topK?: string },
): Promise<void> {
  if (!agentId) {
    console.error('Usage: pinsrai memory search <agentId> --query "..." [--tags "a,b"] [--mode hybrid] [--topK 10]');
    process.exit(1);
  }

  const tags = opts.tags ? opts.tags.split(',').map((t) => t.trim()) : undefined;
  const mode = (opts.mode as SearchMode) ?? 'hybrid';
  const topK = opts.topK ? parseInt(opts.topK, 10) : 10;

  try {
    const results = await searchMemories({
      agentId,
      query: opts.query,
      tags,
      mode,
      topK,
    });

    if (results.length === 0) {
      console.log('No memories found.');
      return;
    }

    console.log(`\nFound ${results.length} memor${results.length === 1 ? 'y' : 'ies'}:`);
    console.log('─'.repeat(60));
    for (const rec of results) {
      console.log(`  [${rec.id.slice(0, 8)}] ${rec.content.slice(0, 100)}${rec.content.length > 100 ? '...' : ''}`);
      console.log(`    Tags: ${rec.tags.join(', ') || '(none)'}  Importance: ${rec.importance.toFixed(4)}  Visibility: ${rec.visibility}`);
    }
    console.log();
  } catch (err) {
    console.error(`Search failed: ${err}`);
    process.exit(1);
  }
}

export async function memoryListCommand(
  agentId: string,
  opts?: { tag?: string },
): Promise<void> {
  if (!agentId) {
    console.error('Usage: pinsrai memory list <agentId> [--tag=...]');
    process.exit(1);
  }

  const tags = opts?.tag ? opts.tag.split(',').map((t) => t.trim()) : undefined;

  try {
    const records = await listMemories(agentId, tags);
    if (records.length === 0) {
      console.log('No memories found.');
      return;
    }

    console.log(`\n${records.length} memor${records.length === 1 ? 'y' : 'ies'} for agent ${agentId}:`);
    console.log('─'.repeat(60));
    for (const rec of records) {
      console.log(`  [${rec.id.slice(0, 8)}] ${rec.content.slice(0, 100)}${rec.content.length > 100 ? '...' : ''}`);
      console.log(`    Tags: ${rec.tags.join(', ') || '(none)'}  Importance: ${rec.importance.toFixed(4)}`);
    }
    console.log();
  } catch (err) {
    console.error(`List failed: ${err}`);
    process.exit(1);
  }
}

export async function memoryForgetCommand(agentId: string): Promise<void> {
  if (!agentId) {
    console.error('Usage: pinsrai memory forget <agentId>');
    process.exit(1);
  }

  try {
    await forgetMemories(agentId);
    console.log(`All memories forgotten for agent ${agentId}.`);
  } catch (err) {
    console.error(`Forget failed: ${err}`);
    process.exit(1);
  }
}
