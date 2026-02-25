/**
 * toolCallTracker.ts — Centralized tracker for per-agent tool/skill call counts.
 * Persists per-agent counts in the AgentStateStore (state.json customData.toolCalls).
 */

import { AgentStateStore } from '../persistence/agentStateStore';
import { loadGlobalConfig, loadAgentConfig } from './config';

export class ToolCallTracker {
  constructor() {}

  canInvoke(agentId: string): { allowed: boolean; reason?: string } {
    const globalCfg = loadGlobalConfig();
    const agentCfg = loadAgentConfig(agentId);

    const perAgentDefault = globalCfg.maxToolCalls?.perAgentDefault ?? Infinity;
    const agentOverride = globalCfg.maxToolCalls?.overrides?.[agentId];
    const agentLimit = agentCfg.maxToolCalls ?? agentOverride ?? perAgentDefault;

    const agentState = new AgentStateStore(agentId);
    const agentCount = agentState.getToolCallCount();
    if (typeof agentLimit === 'number' && agentCount >= agentLimit) {
      return { allowed: false, reason: 'Per-agent tool-call limit reached' };
    }

    return { allowed: true };
  }

  increment(agentId: string): void {
    const agentState = new AgentStateStore(agentId);
    agentState.incrementToolCall();
  }

  resetAgent(agentId: string): void {
    const agentState = new AgentStateStore(agentId);
    agentState.resetToolCalls();
  }

  /** Return per-agent counts. */
  getCounts(agentId: string): { agentCount: number } {
    const out: { agentCount: number } = { agentCount: 0 };
    try {
      const agentState = new AgentStateStore(agentId);
      out.agentCount = agentState.getToolCallCount();
    } catch {
      out.agentCount = 0;
    }
    return out;
  }
}

let _tracker: ToolCallTracker | null = null;
export function getToolCallTracker(): ToolCallTracker {
  if (!_tracker) _tracker = new ToolCallTracker();
  return _tracker;
}
