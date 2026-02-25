/**
 * customScriptProvider.ts — Wraps a user-provided JS file as an LLM provider.
 * This is used when dynamically loading providers from ~/.pinsrAI/providers/.
 * 
 * User scripts should export:
 *   module.exports = {
 *     name: 'my-provider',
 *     supportsModel(model) { return model.startsWith('my-'); },
 *     async call(params) { return { content: '...' }; }
 *   };
 */

import { LLMProvider, LLMCallParams, LLMCallResult } from './providerRegistry';

/**
 * Wraps a dynamically loaded module as an LLMProvider with extra safety.
 */
export class CustomScriptProvider implements LLMProvider {
  name: string;
  private mod: any;

  constructor(mod: any) {
    this.mod = mod;
    this.name = mod.name || 'custom-unknown';
  }

  supportsModel(model: string): boolean {
    try {
      return this.mod.supportsModel(model);
    } catch {
      return false;
    }
  }

  async call(params: LLMCallParams, opts?: { signal?: AbortSignal }): Promise<LLMCallResult> {
    try {
      const result = await this.mod.call(params, opts);
      return {
        content: typeof result.content === 'string' ? result.content : String(result.content ?? ''),
        usage: result.usage,
      };
    } catch (err) {
      throw new Error(`Custom provider "${this.name}" failed: ${err}`);
    }
  }

  async getModels(): Promise<Array<{ id: string; name?: string; description?: string }>> {
    try {
      if (typeof this.mod.getModels === 'function') {
        const out = await this.mod.getModels();
        return Array.isArray(out)
          ? out.map((m: any) => ({ id: m.id || m.name || String(m), name: m.name || m.id || String(m), description: m.description || '' }))
          : [];
      }

      // If module exposes a static `models` array, use it
      if (Array.isArray(this.mod.models) && this.mod.models.length > 0) {
        return this.mod.models.map((m: any) => ({ id: m.id || m.name || String(m), name: m.name || m.id || String(m), description: m.description || '' }));
      }
    } catch (err) {
      // fall through
    }
    return [];
  }
}
