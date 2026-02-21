/**
 * electron-main.ts — Electron main process.
 * Starts the harness backend and exposes IPC channels to the renderer.
 */

import { app, BrowserWindow, ipcMain } from 'electron';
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
  getSkillRegistry().loadSkills();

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
        getSkillRegistry().loadSkills();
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

    // Forward agent events to renderer
    instance.on('message', (msg: any) => {
      mainWindow?.webContents.send('agent:message', { agentId, message: msg });
    });

    return { success: true, name: config.name };
  });

  ipcMain.handle('agents:stop', async (_, agentId: string) => {
    const binding = discordBindings.get(agentId);
    if (binding) {
      await binding.stop();
      discordBindings.delete(agentId);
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

  // Skills management
  ipcMain.handle('skills:list', () => {
    return getSkillRegistry().listAll().map((s) => ({
      name: s.metadata.name,
      version: s.metadata.version,
      description: s.metadata.description,
      requiresCode: s.metadata.requiresCode,
      valid: s.valid,
      errors: s.validationErrors,
      tags: s.metadata.tags,
    }));
  });

  ipcMain.handle('skills:reload', () => {
    getSkillRegistry().loadSkills();
    return { success: true };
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
      getSkillRegistry().loadSkills();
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

  // Global config
  ipcMain.handle('config:get', () => loadGlobalConfig());

  ipcMain.handle('config:save', (_, config: GlobalConfig) => {
    saveGlobalConfig(config);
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
