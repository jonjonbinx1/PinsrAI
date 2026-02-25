/**
 * providerRegistry.ts — Dynamic provider registry.
 * Loads built-in providers and custom user providers from ~/.pinsrAI/providers/.
 */

import * as fs from 'fs';
import * as path from 'path';
import { providersDir } from '../core/pinsrPaths';
import { getSystemLogger } from '../core/logging';

// ─── Provider Interface ──────────────────────────────────────────────────────

export interface LLMCallParams {
  model: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  maxTokens?: number;
  metadata?: Record<string, any>;
}

export interface LLMCallResult {
  content: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

export interface LLMProvider {
  name: string;
  supportsModel(model: string): boolean;
  call(params: LLMCallParams, opts?: { signal?: AbortSignal }): Promise<LLMCallResult>;
  /** Optional: query provider for available models (for UX) */
  getModels?(): Promise<
    Array<{
      id: string;
      name?: string;
      description?: string;
      capabilities?: string[];
      raw?: any;
    }>
  >;
}

// ─── Registry ────────────────────────────────────────────────────────────────

export class ProviderRegistry {
  private providers = new Map<string, LLMProvider>();
  private logger = getSystemLogger();

  /** Register a built-in or custom provider. */
  register(provider: LLMProvider): void {
    this.providers.set(provider.name, provider);
    this.logger.info(`Registered LLM provider: ${provider.name}`);
  }

  /** Unregister a provider. */
  unregister(name: string): void {
    this.providers.delete(name);
  }

  /** Get a provider by name. */
  get(name: string): LLMProvider | undefined {
    return this.providers.get(name);
  }

  /** List all registered provider names. */
  list(): string[] {
    return Array.from(this.providers.keys());
  }

  /** Find a provider that supports a given model. */
  findForModel(model: string): LLMProvider | undefined {
    for (const provider of this.providers.values()) {
      if (provider.supportsModel(model)) {
        return provider;
      }
    }
    return undefined;
  }

  /**
   * Query all registered providers (built-in + custom) for advertised models.
   * Returns an array of { provider, models } entries.
   */
  async discoverModels(): Promise<Array<{ provider: string; models: Array<any> }>> {
    const out: Array<{ provider: string; models: Array<any> }> = [];
    for (const [name, provider] of this.providers.entries()) {
      if (typeof provider.getModels === 'function') {
        try {
          // allow provider to return structured model metadata
          // ensure it resolves even if provider fails
          // eslint-disable-next-line no-await-in-loop
          const models = (await provider.getModels()) || [];
          out.push({ provider: name, models });
        } catch (err) {
          this.logger.warn(`Provider ${name} getModels() failed: ${String(err)}`);
          out.push({ provider: name, models: [] });
        }
      } else {
        out.push({ provider: name, models: [] });
      }
    }
    return out;
  }

  /** Query a single provider for models by provider name. */
  async getModelsForProvider(name: string): Promise<Array<any>> {
    const provider = this.providers.get(name);
    if (!provider || typeof provider.getModels !== 'function') return [];
    try {
      return (await provider.getModels()) || [];
    } catch (err) {
      this.logger.warn(`Provider ${name} getModels() failed: ${String(err)}`);
      return [];
    }
  }

  /**
   * Load custom providers from ~/.pinsrAI/providers/.
   * Each file should export an object implementing LLMProvider.
   */
  async loadCustomProviders(): Promise<void> {
    const dir = providersDir();
    if (!fs.existsSync(dir)) return;

    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
    for (const file of files) {
      try {
        const fullPath = path.join(dir, file);
        // Clear require cache to allow hot-reloading
        delete require.cache[require.resolve(fullPath)];
        const mod = require(fullPath);
        const provider: LLMProvider = mod.default ?? mod;
        if (provider.name && typeof provider.supportsModel === 'function' && typeof provider.call === 'function') {
          this.register(provider);
        } else {
          this.logger.warn(`Custom provider file ${file} does not export a valid LLMProvider`);
        }
      } catch (err) {
        this.logger.error(`Failed to load custom provider ${file}:`, { error: String(err) });
      }
    }
  }
}

/** Singleton registry for the process. */
let _globalRegistry: ProviderRegistry | null = null;

export function getProviderRegistry(): ProviderRegistry {
  if (!_globalRegistry) {
    _globalRegistry = new ProviderRegistry();
  }
  return _globalRegistry;
}
