/**
 * anthropicProvider.ts — Anthropic provider implementation.
 */

import { LLMProvider, LLMCallParams, LLMCallResult } from './providerRegistry';
import { loadGlobalConfig } from '../core/config';

const ANTHROPIC_PREFIXES = ['claude'];

export class AnthropicProvider implements LLMProvider {
  name = 'anthropic';
  private client: any = null;

  private getClient(): any {
    if (!this.client) {
      const Anthropic = require('@anthropic-ai/sdk');
      const config = loadGlobalConfig();
      const apiKey = config.apiKeys['anthropic'] || process.env.ANTHROPIC_API_KEY || '';
      this.client = new (Anthropic.default || Anthropic)({ apiKey });
    }
    return this.client;
  }

  supportsModel(model: string): boolean {
    const lower = model.toLowerCase();
    return ANTHROPIC_PREFIXES.some((prefix) => lower.startsWith(prefix));
  }

  async getModels(): Promise<Array<{ id: string; name?: string; description?: string }>> {
    try {
      const client = this.getClient();
      const listFn = client.models?.list || client.listModels || client.modelsList || client.getModels;
      if (typeof listFn === 'function') {
        const resp = await listFn.call(client);
        const items = resp?.data || resp?.models || resp || [];
        return (items || []).map((m: any) => ({ id: m.id || m.name || m.model, name: m.name || m.id || m.model, description: m.description || m.details || '' }));
      }
    } catch (err) {
      // fall through to defaults
    }

    const common = ['claude-3', 'claude-3.large', 'claude-2', 'claude-instant'];
    return common.map((c) => ({ id: c, name: c }));
  }

  async call(params: LLMCallParams): Promise<LLMCallResult> {
    const client = this.getClient();

    // Anthropic uses a different message format — system goes in a separate param
    const systemMsg = params.messages.find((m) => m.role === 'system');
    const otherMsgs = params.messages.filter((m) => m.role !== 'system');

    const response = await client.messages.create({
      model: params.model,
      max_tokens: params.maxTokens ?? 4096,
      system: systemMsg?.content ?? '',
      messages: otherMsgs.map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      })),
      temperature: params.temperature ?? 0.7,
    });

    const content =
      response.content
        ?.filter((block: any) => block.type === 'text')
        .map((block: any) => block.text)
        .join('') ?? '';

    return {
      content,
      usage: response.usage
        ? {
            promptTokens: response.usage.input_tokens,
            completionTokens: response.usage.output_tokens,
            totalTokens: (response.usage.input_tokens ?? 0) + (response.usage.output_tokens ?? 0),
          }
        : undefined,
    };
  }
}
