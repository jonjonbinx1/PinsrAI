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
      ipcRenderer.invoke('skills:set-decision', agentId, skillName, decision),
  },

  // ─── Config Operations ──────────────────────────────────────────────────
  config: {
    get: () => ipcRenderer.invoke('config:get'),
    save: (config: any) => ipcRenderer.invoke('config:save', config),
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
  // ─── Secrets ────────────────────────────────────────────────────────────
  secrets: {
    list: () => ipcRenderer.invoke('secrets:list'),
    get: (provider: string) => ipcRenderer.invoke('secrets:get', provider),
    set: (provider: string, data: any) => ipcRenderer.invoke('secrets:set', provider, data),
    remove: (provider: string) => ipcRenderer.invoke('secrets:remove', provider),
  },
});
