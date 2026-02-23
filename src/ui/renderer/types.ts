/**
 * Type declarations for the preload bridge exposed to the renderer.
 */

// ─── Skill UI Schema (mirrored from src/skills/skillUiSchema.ts) ──────────────
// These are plain data types — no code, no imports from the main process.

export type UiFieldType =
  | 'text' | 'secret' | 'number' | 'boolean' | 'dropdown'
  | 'array' | 'object' | 'directory' | 'file' | 'link' | 'action';

export interface UiFieldBase {
  key: string;
  label: string;
  description?: string;
  required?: boolean;
  default?: unknown;
}

export interface UiDropdownOption { label: string; value: string; }

export type UiField = UiFieldBase & {
  type: UiFieldType;
  // type-specific extras
  placeholder?: string;
  min?: number; max?: number; step?: number;
  options?: UiDropdownOption[];
  fields?: UiField[];
  itemType?: 'text' | 'number';
  accept?: string;
  url?: string;
  actionId?: string;
};

export interface SkillUiSchema {
  fields: UiField[];
}

export type ConfigSource = 'global' | 'agent' | 'default';

export interface ResolvedSkillConfig {
  values: Record<string, unknown>;
  sources: Record<string, ConfigSource>;
}

export interface SaveSkillConfigResult {
  success: boolean;
  validationErrors: Record<string, string>;
}

export interface UiActionResult {
  success: boolean;
  message: string;
  data?: Record<string, unknown>;
}

export interface OpenDialogPathInfo {
  path: string;
  relpath?: string;
  realpath?: string;
  isDirectory?: boolean;
  size?: number;
  mtime?: string;
  insideWorkspace?: boolean;
  error?: string;
}

export interface OpenDialogResult {
  canceled: boolean;
  paths: OpenDialogPathInfo[];
  error?: string;
}

// ─────────────────────────────────────────────────────────────────────────────

export interface AgentInfo {
  id: string;
  name: string;
  status: string;
  description: string;
}

export interface SkillInfo {
  name: string;
  contributor: string;
  version: string;
  description: string;
  requiresCode: boolean;
  valid: boolean;
  errors: string[];
  tags: string[];
  /** relative path under the skills directory (may include contributor prefix) */
  path?: string;
  /** Declarative UI schema if the skill declared a `ui` section; null otherwise */
  uiSchema: SkillUiSchema | null;
}

export interface MarketplaceSkill {
  contributor: string;
  folderName: string;
  relativePath: string;
  metadata: Record<string, any>;
  readme: string;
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
    // UI Config
    getUiConfig(skillName: string, agentId?: string): Promise<ResolvedSkillConfig>;
    saveUiConfig(
      skillName: string,
      scope: 'global' | 'agent',
      agentId: string | null,
      values: Record<string, unknown>,
    ): Promise<SaveSkillConfigResult>;
    invokeAction(
      actionId: string,
      skillName: string,
      agentId: string | null,
    ): Promise<UiActionResult>;
  };
  config: {
    get(): Promise<any>;
    save(config: any): Promise<{ success: boolean }>;
  };
  providers: {
    list(): Promise<string[]>;
  };
  marketplace: {
    list(): Promise<MarketplaceSkill[]>;
    refresh(): Promise<{ success: boolean }>;
    install(relativePath: string): Promise<{ success: boolean; error?: string; message?: string }>;
  };
  shell: {
    openExternal(url: string): Promise<{ success: boolean; error?: string }>;
  };
  fs: {
    showOpenDialog(opts: { agentId?: string | null; properties?: string[]; defaultPath?: string }): Promise<OpenDialogResult>;
    listDirectory(agentId: string | null, dirPath: string): Promise<{ success: boolean; entries?: Array<{ name: string; isDirectory: boolean; size: number; mtime: string; path: string }>; error?: string; path?: string }>;
  };
  secrets: {
    list(): Promise<string[]>;
    get(provider: string): Promise<Record<string, any> | null>;
    set(provider: string, data: Record<string, any>): Promise<{ success: boolean }>;
    remove(provider: string): Promise<{ success: boolean }>;
  };
  onAgentMessage(callback: (data: { agentId: string; message: any }) => void): () => void;
}

declare global {
  interface Window {
    pinsrAI: PinsrAIBridge;
  }
}
