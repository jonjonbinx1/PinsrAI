/**
 * openaiProvider.ts — OpenAI provider implementation.
 */

import { LLMProvider, LLMCallParams, LLMCallResult } from './providerRegistry';
import { loadGlobalConfig } from '../core/config';

// Known OpenAI model prefixes
const OPENAI_PREFIXES = ['gpt-', 'o1', 'o3', 'o4', 'davinci', 'chatgpt'];

export class OpenAIProvider implements LLMProvider {
  name = 'openai';
  private client: any = null;

  private getClient(): any {
    if (!this.client) {
      const OpenAI = require('openai');
      const config = loadGlobalConfig();
      const apiKey = config.apiKeys['openai'] || process.env.OPENAI_API_KEY || '';
      this.client = new OpenAI({ apiKey });
    }
    return this.client;
  }

  async getModels(): Promise<Array<{ id: string; name?: string; description?: string }>> {
    try {
      const client = this.getClient();
      // try common method names for listing models across SDK versions
      const listFn = client.models?.list || client.listModels || client.modelsList;
      if (typeof listFn === 'function') {
        const resp = await listFn.call(client);
        const items = resp?.data || resp?.models || resp || [];
        return (items || []).map((m: any) => ({ id: m.id || m.name || m.model, name: m.id || m.name || m.model, description: m.description || m.details || '' }));
      }
    } catch (err) {
      // ignore and fall through to default list
    }

    // Fallback common models
    const common = ['gpt-4o', 'gpt-4o-mini', 'gpt-4', 'gpt-4-mini', 'gpt-3.5-turbo', 'o3'];
    return common.map((c) => ({ id: c, name: c }));
  }

  supportsModel(model: string): boolean {
    const lower = model.toLowerCase();
    return OPENAI_PREFIXES.some((prefix) => lower.startsWith(prefix));
  }

  async call(params: LLMCallParams, opts?: { signal?: AbortSignal }): Promise<LLMCallResult> {
    const client = this.getClient();
    // Pass through the AbortSignal when supported by underlying SDK
    const requestOpts: any = {
      model: params.model,
      messages: params.messages,
      temperature: params.temperature ?? 0.7,
      max_tokens: params.maxTokens,
    };
    if (opts?.signal) requestOpts.signal = opts.signal;

    const response = await client.chat.completions.create(requestOpts);

    const choice = response.choices?.[0];
    return {
      content: choice?.message?.content ?? '',
      usage: response.usage
        ? {
            promptTokens: response.usage.prompt_tokens,
            completionTokens: response.usage.completion_tokens,
            totalTokens: response.usage.total_tokens,
          }
        : undefined,
    };
  }
}
