/**
 * agentStateStore.ts — Per-agent runtime state persistence.
 */

import { agentStatePath } from '../core/pinsrPaths';
import { FileStore } from './fileStore';

export interface AgentState {
  createdAt: string;
  lastActive?: string;
  messageCount: number;
  totalTokensUsed?: number;
  customData?: Record<string, any>;
}

const DEFAULT_STATE: AgentState = {
  createdAt: new Date().toISOString(),
  messageCount: 0,
};

export class AgentStateStore {
  private store: FileStore<AgentState>;

  constructor(agentId: string) {
    this.store = new FileStore<AgentState>(agentStatePath(agentId));
  }

  load(): AgentState {
    return this.store.readOrDefault({ ...DEFAULT_STATE });
  }

  save(state: AgentState): void {
    this.store.write(state);
  }

  incrementMessageCount(): void {
    this.store.update((current) => {
      const state = current ?? { ...DEFAULT_STATE };
      state.messageCount += 1;
      state.lastActive = new Date().toISOString();
      return state;
    });
  }

  addTokenUsage(tokens: number): void {
    this.store.update((current) => {
      const state = current ?? { ...DEFAULT_STATE };
      state.totalTokensUsed = (state.totalTokensUsed ?? 0) + tokens;
      return state;
    });
  }

  setCustomData(key: string, value: any): void {
    this.store.update((current) => {
      const state = current ?? { ...DEFAULT_STATE };
      if (!state.customData) state.customData = {};
      state.customData[key] = value;
      return state;
    });
  }

  /** Tool-call helpers */
  getToolCallCount(): number {
    const state = this.store.readOrDefault({ ...DEFAULT_STATE });
    return (state.customData && state.customData.toolCalls) ? state.customData.toolCalls : 0;
  }

  incrementToolCall(): void {
    this.store.update((current) => {
      const state = current ?? { ...DEFAULT_STATE };
      if (!state.customData) state.customData = {};
      state.customData.toolCalls = (state.customData.toolCalls ?? 0) + 1;
      state.lastActive = new Date().toISOString();
      return state;
    });
  }

  resetToolCalls(): void {
    this.store.update((current) => {
      const state = current ?? { ...DEFAULT_STATE };
      if (!state.customData) state.customData = {};
      state.customData.toolCalls = 0;
      return state;
    });
  }
}
