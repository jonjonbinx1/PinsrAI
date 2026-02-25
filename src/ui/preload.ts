/**
 * preload.ts — Electron preload script.
 * Exposes a safe IPC bridge to the renderer via contextBridge.
 */

import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('pinsrAI', {
  // ─── Agent Operations ────────────────────────────────────────────────────
  agents: {
    list: () => ipcRenderer.invoke('agents:list'),
    create: (name: string, description?: string) =>
      ipcRenderer.invoke('agents:create', name, description),
    delete: (agentId: string) => ipcRenderer.invoke('agents:delete', agentId),
    start: (agentId: string) => ipcRenderer.invoke('agents:start', agentId),
    stop: (agentId: string) => ipcRenderer.invoke('agents:stop', agentId),
    sendMessage: (agentId: string, message: string) =>
      ipcRenderer.invoke('agents:send-message', agentId, message),
    cancelMessage: (agentId: string) => ipcRenderer.invoke('agents:cancel-message', agentId),
    getHistory: (agentId: string) => ipcRenderer.invoke('agents:get-history', agentId),
    getConfig: (agentId: string) => ipcRenderer.invoke('agents:get-config', agentId),
    saveConfig: (agentId: string, config: any) =>
      ipcRenderer.invoke('agents:save-config', agentId, config),
    getSoul: (agentId: string) => ipcRenderer.invoke('agents:get-soul', agentId),
    saveSoul: (agentId: string, content: string) =>
      ipcRenderer.invoke('agents:save-soul', agentId, content),
    respondToolcall: (agentId: string, decision: boolean) => ipcRenderer.invoke('agents:respond-toolcall', agentId, decision),
  },

  // ─── Skill Operations ───────────────────────────────────────────────────
  skills: {
    list: () => ipcRenderer.invoke('skills:list'),
    reload: () => ipcRenderer.invoke('skills:reload'),
    sync: () => ipcRenderer.invoke('skills:sync'),
    verify: () => ipcRenderer.invoke('skills:verify'),
    update: () => ipcRenderer.invoke('skills:update'),
    getVerificationStatus: (agentId: string) =>
      ipcRenderer.invoke('skills:verification-status', agentId),
    setDecision: (agentId: string, skillName: string, decision: string) =>
      ipcRenderer.invoke('skills:set-decision', agentId, skillName, decision),    // ─ UI Config ────────────────────────────────────────────────
    getUiConfig: (skillName: string, agentId?: string) =>
      ipcRenderer.invoke('skills:get-ui-config', skillName, agentId),
    saveUiConfig: (
      skillName: string,
      scope: 'global' | 'agent',
      agentId: string | null,
      values: Record<string, unknown>,
    ) => ipcRenderer.invoke('skills:save-ui-config', skillName, scope, agentId, values),
    invokeAction: (actionId: string, skillName: string, agentId: string | null) =>
      ipcRenderer.invoke('skills:ui-action', actionId, skillName, agentId),  },

  // ─── Config Operations ──────────────────────────────────────────────────
  config: {
    get: () => ipcRenderer.invoke('config:get'),
    save: (config: any) => ipcRenderer.invoke('config:save', config),
  },
  toolcalls: {
    get: (agentId: string) => ipcRenderer.invoke('toolcalls:get', agentId),
    resetAgent: (agentId: string) => ipcRenderer.invoke('toolcalls:reset-agent', agentId),
  },

  // ─── Provider Operations ────────────────────────────────────────────────
  providers: {
    list: () => ipcRenderer.invoke('providers:list'),
    discoverModels: () => ipcRenderer.invoke('providers:discover-models'),
    getModelsForProvider: (name: string) => ipcRenderer.invoke('providers:get-models', name),
  },

  // ─── Events ─────────────────────────────────────────────────────────────
  onAgentMessage: (callback: (data: { agentId: string; message: any }) => void) => {
    const handler = (_event: any, data: any) => callback(data);
    ipcRenderer.on('agent:message', handler);
    return () => ipcRenderer.removeListener('agent:message', handler);
  },
  // Subscribe to messages for a specific agent only. Returns an unsubscribe function.
  onAgentMessageForAgent: (agentId: string, callback: (message: any) => void) => {
    const channel = `agent:message:${agentId}`;
    const handler = (_event: any, data: any) => callback(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  onAgentToolLimit: (callback: (data: { agentId: string; skillName?: string; reason?: string }) => void) => {
    const handler = (_event: any, data: any) => callback(data);
    ipcRenderer.on('agent:tool-limit', handler);
    return () => ipcRenderer.removeListener('agent:tool-limit', handler);
  },
  onAgentToolLimitForAgent: (agentId: string, callback: (data: any) => void) => {
    const channel = `agent:tool-limit:${agentId}`;
    const handler = (_event: any, data: any) => callback(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  // Subscribe to plan updates for a specific agent. The callback receives the
  // full Plan object each time it changes. Returns cleanup function.
  onAgentPlanForAgent: (agentId: string, callback: (plan: any) => void) => {
    const channel = `agent:plan:${agentId}`;
    const handler = (_event: any, data: any) => callback(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },

  // ─── Marketplace ─────────────────────────────────────────────────────────
  marketplace: {
    list: () => ipcRenderer.invoke('marketplace:list'),
    refresh: () => ipcRenderer.invoke('marketplace:refresh'),
    install: (relativePath: string) => ipcRenderer.invoke('marketplace:install', relativePath),
  },

  // ─── Secrets ────────────────────────────────────────────────────────────
  secrets: {
    list: () => ipcRenderer.invoke('secrets:list'),
    get: (provider: string) => ipcRenderer.invoke('secrets:get', provider),
    set: (provider: string, data: any) => ipcRenderer.invoke('secrets:set', provider, data),
    remove: (provider: string) => ipcRenderer.invoke('secrets:remove', provider),
  },
  // ─── File system / Explorer (safe) ─────────────────────────────────────
  fs: {
    showOpenDialog: (opts: { agentId?: string | null; properties?: string[]; defaultPath?: string }) =>
      ipcRenderer.invoke('fs:show-open-dialog', opts),
    listDirectory: (agentId: string | null, dirPath: string) => ipcRenderer.invoke('fs:list-directory', agentId, dirPath),
  },
  // ─── Shell ─────────────────────────────────────────────────────
  shell: {
    /** Open an https:// URL in the default system browser. */
    openExternal: (url: string) => ipcRenderer.invoke('shell:open-external', url),
  },});
