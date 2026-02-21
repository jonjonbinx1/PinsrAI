#!/usr/bin/env node
/**
 * CLI entry point for PinsrAI harness.
 * Usage:
 *   pinsrai init
 *   pinsrai agents
 *   pinsrai create-agent <name> [description]
 *   pinsrai delete-agent <id>
 *   pinsrai start <id>
 *   pinsrai chat <id>
 *   pinsrai skills
 *   pinsrai sync-skills
 *   pinsrai verify-skills
 *   pinsrai update-skills
 *   pinsrai config
 */

import {
  initCommand,
  listAgentsCommand,
  createAgentCommand,
  deleteAgentCommand,
  startAgentCommand,
  chatCommand,
  listSkillsCommand,
  syncSkillsCommand,
  verifySkillsCommand,
  updateSkillsCommand,
  installSkillsCommand,
  revertSkillCommand,
  showConfigCommand,
  memorySaveCommand,
  memorySearchCommand,
  memoryListCommand,
  memoryForgetCommand,
} from './commands';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  // Global error handling
  process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err.message);
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection:', reason);
    process.exit(1);
  });

  try {
    switch (command) {
      case 'init':
        await initCommand();
        break;

      case 'agents':
      case 'list-agents':
        await listAgentsCommand();
        break;

      case 'create-agent':
        if (!args[1]) {
          console.error('Usage: pinsrai create-agent <name> [description]');
          process.exit(1);
        }
        await createAgentCommand(args[1], args.slice(2).join(' ') || undefined);
        break;

      case 'delete-agent':
        if (!args[1]) {
          console.error('Usage: pinsrai delete-agent <agent-id>');
          process.exit(1);
        }
        await deleteAgentCommand(args[1]);
        break;

      case 'start':
        if (!args[1]) {
          console.error('Usage: pinsrai start <agent-id>');
          process.exit(1);
        }
        await startAgentCommand(args[1]);
        break;

      case 'chat':
        if (!args[1]) {
          console.error('Usage: pinsrai chat <agent-id>');
          process.exit(1);
        }
        await chatCommand(args[1]);
        break;

      case 'skills':
      case 'list-skills':
        await listSkillsCommand();
        break;

      case 'install-skills': {
        // flags: --force, --version <ver>
        const force = args.includes('--force') || args.includes('-f');
        const yes = args.includes('--yes') || args.includes('-y');
        const vIndex = args.indexOf('--version');
        const version = vIndex !== -1 && args[vIndex + 1] ? args[vIndex + 1] : undefined;
        await installSkillsCommand({ force, version, yes });
        break;
      }

      case 'revert-skill': {
        if (!args[1]) {
          console.error('Usage: pinsrai revert-skill <skillName> --version <version>');
          process.exit(1);
        }
        const name = args[1];
        const vIndex = args.indexOf('--version');
        const version = vIndex !== -1 && args[vIndex + 1] ? args[vIndex + 1] : undefined;
        if (!version) {
          console.error('You must specify --version <version> to revert.');
          process.exit(1);
        }
        await revertSkillCommand(name, version);
        break;
      }

      case 'sync-skills':
        await syncSkillsCommand();
        break;

      case 'verify-skills':
        await verifySkillsCommand();
        break;

      case 'update-skills':
        await updateSkillsCommand();
        break;

      case 'config':
        await showConfigCommand();
        break;

      case 'secrets': {
        // Usage: pinsrai secrets list
        //        pinsrai secrets get <provider>
        //        pinsrai secrets set <provider> <json> | --file <path>
        //        pinsrai secrets remove <provider>
        const sub = args[1];
        switch (sub) {
          case 'list':
            await (await import('./commands')).secretsListCommand();
            break;
          case 'get':
            await (await import('./commands')).secretsGetCommand(args[2]);
            break;
          case 'set': {
            // check for --file
            const fileIndex = args.indexOf('--file');
            if (fileIndex !== -1 && args[fileIndex + 1]) {
              await (await import('./commands')).secretsSetCommand(args[2], undefined, { file: args[fileIndex + 1] });
            } else {
              await (await import('./commands')).secretsSetCommand(args[2], args[3]);
            }
            break;
          }
          case 'remove':
            await (await import('./commands')).secretsRemoveCommand(args[2]);
            break;
          default:
            console.error('Usage: pinsrai secrets <list|get|set|remove> ...');
            process.exit(1);
        }
        break;
      }

      case 'memory': {
        // Usage: pinsrai memory save <agentId> --content "..." --tags "a,b" --importance 0.8 --visibility private
        //        pinsrai memory search <agentId> --query "..." --tags "a,b" --mode hybrid --topK 10
        //        pinsrai memory list <agentId> [--tag=...]
        //        pinsrai memory forget <agentId>
        const memSub = args[1];
        const memAgentId = args[2];
        const parseFlag = (flag: string): string | undefined => {
          const idx = args.indexOf(flag);
          return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
        };
        switch (memSub) {
          case 'save':
            await memorySaveCommand(memAgentId, {
              content: parseFlag('--content'),
              tags: parseFlag('--tags'),
              importance: parseFlag('--importance'),
              visibility: parseFlag('--visibility'),
            });
            break;
          case 'search':
            await memorySearchCommand(memAgentId, {
              query: parseFlag('--query'),
              tags: parseFlag('--tags'),
              mode: parseFlag('--mode'),
              topK: parseFlag('--topK'),
            });
            break;
          case 'list':
            await memoryListCommand(memAgentId, {
              tag: parseFlag('--tag'),
            });
            break;
          case 'forget':
            await memoryForgetCommand(memAgentId);
            break;
          default:
            console.error('Usage: pinsrai memory <save|search|list|forget> <agentId> ...');
            process.exit(1);
        }
        break;
      }

      case 'help':
      case '--help':
      case '-h':
      case undefined:
        printHelp();
        break;

      default:
        console.error(`Unknown command: ${command}`);
        printHelp();
        process.exit(1);
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

function printHelp(): void {
  console.log(`
PinsrAI - Agentic Harness CLI

Usage: pinsrai <command> [options]

Commands:
  init                        Initialize PinsrAI directories and config
  agents                      List all agents
  create-agent <name> [desc]  Create a new agent
  delete-agent <id>           Delete an agent
  start <id>                  Start an agent
  chat <id>                   Interactive chat with an agent
  skills                      List all skills
  sync-skills                 Sync remote skills repository  
  verify-skills               Verify local skills against remote
  update-skills               Pull skill updates from remote
  install-skills              Install bundled project skills into user skills dir
  revert-skill <name> --version <v>  Revert a skill to a specific version (from backups or bundled)
  Options for install-skills: --force, --yes (bypass confirmation), --version <v>
  config                      Show global configuration
  secrets                     Manage stored provider secrets
    subcommands:
      list
      get <provider>
      set <provider> <json> | --file <path>
      remove <provider)
  memory                      Manage agent memory store
    subcommands:
      save <agentId> --content "..." --tags "a,b" --importance 0.8 --visibility private
      search <agentId> --query "..." --tags "a,b" --mode hybrid --topK 10
      list <agentId> [--tag=...]
      forget <agentId>
  help                        Show this help message

Agent data is stored in: ~/.pinsrAI/agents/
Skills are in the project's /skills/ directory.
`);
}

main();
