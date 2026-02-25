/**
 * electron-main.ts — Electron main process.
 * Starts the harness backend and exposes IPC channels to the renderer.
 */

import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { dialog } from 'electron';
import * as path from 'path';
import { AgentManager } from '../core/agentManager';
import { loadGlobalConfig, saveGlobalConfig, GlobalConfig, loadAgentConfig, saveAgentConfig, AgentConfig } from '../core/config';
import { initializeProviders } from '../core/llmRouter';
import { getSkillRegistry } from '../core/skillRegistry';
import { ensureBaseDirs } from '../core/pinsrPaths';
import { getSecretsManager } from '../core/secretsManager';
import { getSystemLogger } from '../core/logging';
import { syncRemoteSkillsRepo, verifyAllSkills, pullSkillUpdates } from '../skills/skillVerifier';
import { installBundledSkills } from '../skills/installer';
import { DiscordAgentBinding } from '../discord/discordAgentBinding';
import { getDiscordClientManager } from '../discord/discordClientManager';
import { VerificationStateStore } from '../persistence/verificationStateStore';
import { uiActionRegistry, registerBuiltinActions } from '../skills/uiActionRegistry';
import { resolveSkillConfig, saveSkillConfig } from '../core/skillUiConfig';
import * as fs from 'fs';
import { agentDir, pinsrRoot } from '../core/pinsrPaths';

let mainWindow: BrowserWindow | null = null;
const agentManager = new AgentManager();
const discordBindings = new Map<string, DiscordAgentBinding>();
const logger = getSystemLogger();
const activeMessageControllers = new Map<string, AbortController>();

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'PinsrAI',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

async function initializeBackend(): Promise<void> {
  logger.info('Initializing PinsrAI backend...');
  ensureBaseDirs();
  await initializeProviders();
  // Ensure bundled skills are present in the user's skills directory for the GUI.
  await installBundledSkills({ force: false, backup: true });
  await getSkillRegistry().loadSkills();

  // Register built-in UI action handlers
  registerBuiltinActions();

  // Start periodic skill verification if enabled
  const globalConfig = loadGlobalConfig();
  if (globalConfig.verification.enabled && globalConfig.verification.autoUpdate) {
    startPeriodicSync(globalConfig.verification.updateIntervalMinutes);
  }

  logger.info('Backend initialized.');
}

function startPeriodicSync(intervalMinutes: number): void {
  const intervalMs = intervalMinutes * 60 * 1000;
  setInterval(async () => {
    try {
      logger.info('Running periodic skill sync...');
      await syncRemoteSkillsRepo();
      const config = loadGlobalConfig();
      if (config.verification.autoUpdate) {
        await pullSkillUpdates();
        await getSkillRegistry().loadSkills();
      }
    } catch (err) {
      logger.error(`Periodic sync failed: ${err}`);
    }
  }, intervalMs);
}

// ─── IPC Handlers ────────────────────────────────────────────────────────────

function registerIpcHandlers(): void {
  // Agent management
  ipcMain.handle('agents:list', () => agentManager.discoverAgents());

  ipcMain.handle('agents:create', (_, name: string, description?: string) =>
    agentManager.createAgent(name, description),
  );

  ipcMain.handle('agents:delete', async (_, agentId: string) => {
    await agentManager.deleteAgent(agentId);
    return { success: true };
  });

  ipcMain.handle('agents:start', async (_, agentId: string) => {
    const instance = await agentManager.startAgent(agentId);

    // Start Discord binding if configured
    const config = loadAgentConfig(agentId);
    if (config.discord.enabled && config.discord.botToken) {
      const binding = new DiscordAgentBinding(instance, config);
      await binding.start();
      discordBindings.set(agentId, binding);
    }

    // Forward agent events to renderer. Send both a generic channel and a
    // per-agent channel to allow renderer windows to subscribe to only the
    // agent they care about.
    instance.on('message', (msg: any) => {
      try {
        mainWindow?.webContents.send('agent:message', { agentId, message: msg });
        // Per-agent channel (safe, deterministic delivery for a single-agent view)
        mainWindow?.webContents.send(`agent:message:${agentId}`, msg);
      } catch (e) {
        // Best-effort — don't let UI notification failures crash the agent
        logger.warn(`Failed to forward agent message for ${agentId}: ${e}`);
      }
    });
    instance.on('tool-limit', (data: any) => {
      try {
        mainWindow?.webContents.send('agent:tool-limit', { agentId, ...data });
        mainWindow?.webContents.send(`agent:tool-limit:${agentId}`, data);
      } catch (e) {
        logger.warn(`Failed to forward agent tool-limit for ${agentId}: ${e}`);
      }
    });

    // forward plan updates likewise
    instance.on('plan', (plan: any) => {
      try {
        mainWindow?.webContents.send('agent:plan', { agentId, plan });
        mainWindow?.webContents.send(`agent:plan:${agentId}`, plan);
      } catch (e) {
        logger.warn(`Failed to forward agent plan for ${agentId}: ${e}`);
      }
    });

    return { success: true, name: config.name };
  });

  ipcMain.handle('agents:stop', async (_, agentId: string) => {
    const binding = discordBindings.get(agentId);
    if (binding) {
      await binding.stop();
      discordBindings.delete(agentId);
    }
    // If there's an in-flight message for this agent, abort it so the
    // agent's processing halts promptly before stopping the instance.
    const controller = activeMessageControllers.get(agentId);
    if (controller) {
      try {
        controller.abort();
      } catch (e) {
        logger.warn(`Failed to abort active message controller for ${agentId}: ${e}`);
      }
      activeMessageControllers.delete(agentId);
    }

    await agentManager.stopAgent(agentId);
    return { success: true };
  });

  ipcMain.handle('agents:send-message', async (_, agentId: string, message: string) => {
    const agent = agentManager.getAgent(agentId);
    if (!agent) throw new Error(`Agent ${agentId} is not running`);
    if (activeMessageControllers.has(agentId)) {
      throw new Error('Another message is already in-flight for this agent');
    }

    const controller = new AbortController();
    activeMessageControllers.set(agentId, controller);

    try {
      const response = await agent.processMessage(message, controller.signal as any);
      return { response };
    } finally {
      activeMessageControllers.delete(agentId);
    }
  });

  // Agent tool-call decision (approve/decline) from UI
  ipcMain.handle('agents:respond-toolcall', async (_, agentId: string, decision: boolean) => {
    const inst = agentManager.getAgent(agentId);
    if (!inst) return { success: false, error: 'Agent not running' };
    try {
      if (typeof (inst as any).respondToToolCall === 'function') {
        (inst as any).respondToToolCall(decision);
        return { success: true };
      }
    } catch (err) {
      return { success: false, error: String(err) };
    }
    return { success: false, error: 'Respond handler not available' };
  });

  ipcMain.handle('agents:cancel-message', async (_, agentId: string) => {
    const controller = activeMessageControllers.get(agentId);
    if (!controller) return { success: false };
    try {
      controller.abort();
      return { success: true };
    } catch (err) {
      return { success: false };
    }
  });

  ipcMain.handle('agents:get-history', (_, agentId: string) => {
    const agent = agentManager.getAgent(agentId);
    if (!agent) return [];
    return agent.getHistory();
  });

  ipcMain.handle('agents:get-config', (_, agentId: string) => loadAgentConfig(agentId));

  ipcMain.handle('agents:save-config', (_, agentId: string, config: AgentConfig) => {
    saveAgentConfig(agentId, config);
    const agent = agentManager.getAgent(agentId);
    if (agent) agent.reloadConfig();
    return { success: true };
  });

  ipcMain.handle('agents:get-soul', (_, agentId: string) => {
    const { agentSoulPath } = require('../core/pinsrPaths');
    const soulPath = agentSoulPath(agentId);
    if (!fs.existsSync(soulPath)) return '';
    return fs.readFileSync(soulPath, 'utf-8');
  });

  ipcMain.handle('agents:save-soul', (_, agentId: string, content: string) => {
    const { agentSoulPath, agentDir: getAgentDir } = require('../core/pinsrPaths');
    const soulPath = agentSoulPath(agentId);
    const dir = path.dirname(soulPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(soulPath, content, 'utf-8');
    // The SoulLoader's file-watcher will automatically pick up the change
    // if the agent is running. No explicit reload call needed.
    return { success: true };
  });

  // Skills management
  ipcMain.handle('skills:list', () => {
    const { localSkillsDir } = require('../core/pinsrPaths');
    return getSkillRegistry().listAll().map((s) => {
      let relPath: string | undefined;
      try {
        relPath = path.relative(localSkillsDir(), s.folderPath).replace(/\\/g, '/');
      } catch {
        relPath = undefined;
      }
      return {
        name: s.metadata.name,
        contributor: s.metadata.contributor || '',
        version: s.metadata.version,
        description: s.metadata.description,
        requiresCode: s.metadata.requiresCode,
        valid: s.valid,
        errors: s.validationErrors,
        tags: s.metadata.tags,
        path: relPath,
        uiSchema: s.uiSchema ?? null,
      };
    });
  });

  ipcMain.handle('skills:reload', () => {
    return (async () => {
      await getSkillRegistry().loadSkills();
      return { success: true };
    })();
  });

  ipcMain.handle('skills:sync', async () => {
    await syncRemoteSkillsRepo();
    return { success: true };
  });

  ipcMain.handle('skills:verify', async () => {
    await syncRemoteSkillsRepo();
    const results = verifyAllSkills();
    const output: Record<string, any> = {};
    for (const [name, record] of results) {
      output[name] = record;
    }
    return output;
  });

  ipcMain.handle('skills:update', async () => {
    await syncRemoteSkillsRepo();
    const updated = await pullSkillUpdates();
    if (updated.length > 0) {
      await getSkillRegistry().loadSkills();
    }
    return { updated };
  });

  ipcMain.handle('skills:verification-status', (_, agentId: string) => {
    const store = new VerificationStateStore(agentId);
    const records = store.loadAll();
    const output: Record<string, any> = {};
    for (const [name, record] of records) {
      output[name] = record;
    }
    return output;
  });

  ipcMain.handle(
    'skills:set-decision',
    (_, agentId: string, skillName: string, decision: string) => {
      const registry = getSkillRegistry();
      registry.setUserDecision(
        agentId,
        skillName,
        decision as 'allow-once' | 'always-allow' | 'quarantine',
      );
      return { success: true };
    },
  );

  // Marketplace
  ipcMain.handle('marketplace:list', async () => {
    const { listRemoteSkills } = require('../skills/marketplace');
    // ensure repo is synced and return catalog
    const skills = await listRemoteSkills();
    return skills;
  });

  ipcMain.handle('marketplace:refresh', async () => {
    const { syncRemoteSkillsRepo } = require('../skills/skillVerifier');
    await syncRemoteSkillsRepo();
    return { success: true };
  });

  ipcMain.handle('marketplace:install', async (_event: any, relativePath: string) => {
    const { installRemoteSkill } = require('../skills/marketplace');
    const result = await installRemoteSkill(relativePath);
    return result;
  });

  // Global config
  ipcMain.handle('config:get', () => loadGlobalConfig());

  ipcMain.handle('config:save', (_, config: GlobalConfig) => {
    logger.info(`Global config save requested: provider=${config.defaultProvider} model=${config.defaultModel}`);
    saveGlobalConfig(config);
    return { success: true };
  });

  // Tool-call counters API (per-agent only)
  ipcMain.handle('toolcalls:get', (_, agentId: string) => {
    const { getToolCallTracker } = require('../core/toolCallTracker');
    const tracker = getToolCallTracker();
    return tracker.getCounts(agentId);
  });

  ipcMain.handle('toolcalls:reset-agent', async (_, agentId: string) => {
    const { getToolCallTracker } = require('../core/toolCallTracker');
    const tracker = getToolCallTracker();
    tracker.resetAgent(agentId);
    // Also attempt to notify running agent instance
    try {
      const instance = agentManager.getAgent(agentId);
      if (instance && typeof instance.resetToolCalls === 'function') {
        instance.resetToolCalls();
      }
    } catch {}
    return { success: true };
  });

  // Providers
  ipcMain.handle('providers:list', () => {
    const { getProviderRegistry } = require('../providers/providerRegistry');
    return getProviderRegistry().list();
  });

  ipcMain.handle('providers:discover-models', async () => {
    const { getProviderRegistry } = require('../providers/providerRegistry');
    return await getProviderRegistry().discoverModels();
  });

  ipcMain.handle('providers:get-models', async (_, name: string) => {
    const { getProviderRegistry } = require('../providers/providerRegistry');
    return await getProviderRegistry().getModelsForProvider(name);
  });

  // Secrets management
  ipcMain.handle('secrets:list', async () => {
    return await getSecretsManager().list();
  });

  ipcMain.handle('secrets:get', async (_, provider: string) => {
    return await getSecretsManager().get(provider);
  });

  ipcMain.handle('secrets:set', async (_, provider: string, data: Record<string, any>) => {
    await getSecretsManager().set(provider, data);
    return { success: true };
  });

  ipcMain.handle('secrets:remove', async (_, provider: string) => {
    await getSecretsManager().remove(provider);
    return { success: true };
  });

  // ─── Skill UI Config ────────────────────────────────────────────────────────

  /**
   * Get merged skill config for a given skill.
   * Returns { values, sources } where sources maps each key to 'global'|'agent'|'default'.
   */
  ipcMain.handle(
    'skills:get-ui-config',
    (_, skillName: string, agentId?: string) => {
      const skill = getSkillRegistry().get(skillName);
      const schema = skill?.uiSchema;
      return resolveSkillConfig(skillName, agentId, schema);
    },
  );

  /**
   * Save skill config for a given scope.
   * Returns { success, validationErrors }.
   */
  ipcMain.handle(
    'skills:save-ui-config',
    (
      _,
      skillName: string,
      scope: 'global' | 'agent',
      agentId: string | null,
      values: Record<string, unknown>,
    ) => {
      const skill = getSkillRegistry().get(skillName);
      const schema = skill?.uiSchema;
      return saveSkillConfig(skillName, scope, agentId, values, schema);
    },
  );

  /**
   * Invoke a harness-registered UI action button handler.
   * Skills CANNOT register handlers — only the harness can.
   */
  ipcMain.handle(
    'skills:ui-action',
    async (
      _,
      actionId: string,
      skillName: string,
      agentId: string | null,
    ) => {
      const skill = getSkillRegistry().get(skillName);
      const schema = skill?.uiSchema;
      const { values } = resolveSkillConfig(skillName, agentId, schema);
      return uiActionRegistry.invoke(actionId, { skillName, config: values, agentId });
    },
  );

  /**
   * Open an external URL in the system default browser.
   * Only HTTPS URLs are allowed (enforced in the schema parser and here).
   */
  ipcMain.handle('shell:open-external', async (_, url: string) => {
    if (!/^https:\/\//i.test(url)) {
      return { success: false, error: 'Only https:// URLs are allowed.' };
    }
    try {
      await shell.openExternal(url);
      return { success: true };
    } catch (err) {
      return { success: false, error: String(err) };
    }
  });

  // ─── File Explorer IPC (safe) ───────────────────────────────────────────

  ipcMain.handle('fs:show-open-dialog', async (_event, opts: {
    agentId?: string | null;
    properties?: Array<'openFile'|'openDirectory'|'multiSelections'|'showHiddenFiles'>;
    defaultPath?: string;
  }) => {
    try {
      const defaultPath = opts.defaultPath || (opts.agentId ? agentDir(opts.agentId) : pinsrRoot());
      const res = await dialog.showOpenDialog(mainWindow!, {
        defaultPath,
        properties: opts.properties ?? ['openFile'],
      });
      if (res.canceled) return { canceled: true, paths: [] };

      const results: Array<Record<string, any>> = [];
      const workspaceRoot = opts.agentId ? await fs.promises.realpath(agentDir(opts.agentId)) : await fs.promises.realpath(pinsrRoot());

      for (const p of res.filePaths) {
        try {
          const real = await fs.promises.realpath(p);
          const stat = await fs.promises.stat(real);
          const isInside = real === workspaceRoot || real.startsWith(workspaceRoot + require('path').sep);
          const rel = isInside ? path.relative(workspaceRoot, real).split(path.sep).join('/') || '.' : undefined;
          results.push({
            path: p,
            realpath: real,
            relpath: rel,
            isDirectory: stat.isDirectory(),
            size: stat.size,
            mtime: stat.mtime.toISOString(),
            insideWorkspace: isInside,
          });
        } catch (err) {
          results.push({ path: p, error: String(err) });
        }
      }

      return { canceled: false, paths: results };
    } catch (err) {
      return { canceled: true, error: String(err), paths: [] };
    }
  });

  ipcMain.handle('fs:list-directory', async (_event, agentId: string | null, dirPath: string) => {
    try {
      const workspaceRoot = agentId ? await fs.promises.realpath(agentDir(agentId)) : await fs.promises.realpath(pinsrRoot());
      const resolved = require('path').resolve(agentId ? agentDir(agentId) : pinsrRoot(), dirPath);
      const real = await fs.promises.realpath(resolved);
      const inside = real === workspaceRoot || real.startsWith(workspaceRoot + require('path').sep);
      if (!inside) {
        return { success: false, error: 'Requested directory is outside agent workspace', path: real };
      }
      const entries = await fs.promises.readdir(real, { withFileTypes: true });
      const items = await Promise.all(entries.map(async (e) => {
        const child = require('path').join(real, e.name);
        const stat = await fs.promises.stat(child);
        return { name: e.name, isDirectory: e.isDirectory(), size: stat.size, mtime: stat.mtime.toISOString(), path: child };
      }));
      return { success: true, entries: items, path: real };
    } catch (err) {
      return { success: false, error: String(err) };
    }
  });

}

// ─── App Lifecycle ───────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  try {
    await initializeBackend();
  } catch (err) {
    logger.error(`Backend initialization failed: ${err}`);
  }

  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', async () => {
  logger.info('Shutting down...');
  // Stop all Discord bindings
  for (const [_, binding] of discordBindings) {
    try { await binding.stop(); } catch {}
  }
  await getDiscordClientManager().destroyAll();
  await agentManager.stopAll();
});
