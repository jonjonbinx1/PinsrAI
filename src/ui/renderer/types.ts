/**
 * Type declarations for the preload bridge exposed to the renderer.
 */

export interface AgentInfo {
  id: string;
  name: string;
  status: string;
  description: string;
}

export interface SkillInfo {
  name: string;
  version: string;
  description: string;
  requiresCode: boolean;
  valid: boolean;
  errors: string[];
  tags: string[];
}

export interface ConversationMessage {
  id: string;
  role: string;
  content: string;
  timestamp: string;
  metadata?: Record<string, any>;
}

export interface PinsrAIBridge {
  agents: {
    list(): Promise<AgentInfo[]>;
    create(name: string, description?: string): Promise<string>;
    delete(agentId: string): Promise<{ success: boolean }>;
    start(agentId: string): Promise<{ success: boolean; name: string }>;
    stop(agentId: string): Promise<{ success: boolean }>;
    sendMessage(agentId: string, message: string): Promise<{ response: string }>;
    cancelMessage(agentId: string): Promise<{ success: boolean }>;
    getHistory(agentId: string): Promise<ConversationMessage[]>;
    getConfig(agentId: string): Promise<any>;
    saveConfig(agentId: string, config: any): Promise<{ success: boolean }>;
  };
  skills: {
    list(): Promise<SkillInfo[]>;
    reload(): Promise<{ success: boolean }>;
    sync(): Promise<{ success: boolean }>;
    verify(): Promise<Record<string, any>>;
    update(): Promise<{ updated: string[] }>;
    getVerificationStatus(agentId: string): Promise<Record<string, any>>;
    setDecision(agentId: string, skillName: string, decision: string): Promise<{ success: boolean }>;
  };
  config: {
    get(): Promise<any>;
    save(config: any): Promise<{ success: boolean }>;
  };
  providers: {
    list(): Promise<string[]>;
  };
  onAgentMessage(callback: (data: { agentId: string; message: any }) => void): () => void;
}

declare global {
  interface Window {
    pinsrAI: PinsrAIBridge;
  }
}
