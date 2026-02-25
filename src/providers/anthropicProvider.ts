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

  async call(params: LLMCallParams, opts?: { signal?: AbortSignal }): Promise<LLMCallResult> {
    const client = this.getClient();

    // Collect ALL system messages (not just the first one) so that skill lists,
    // injected memories, and step-specific context are all sent to the model.
    // This also fixes a pre-existing bug where only systemMsgs[0] was forwarded.
    const systemMsgs = params.messages.filter((m) => m.role === 'system');
    const otherMsgs = params.messages.filter((m) => m.role !== 'system');

    // Gap 6 — Prompt Caching: pass system content as an array of text blocks.
    // The first block (SOUL prompt / main persona) is marked `ephemeral` so
    // Anthropic can reuse the KV cache across successive calls, reducing
    // latency by >2× and cutting prompt-token cost by up to 90 % for repeated
    // large system prompts (Anthropic prompt caching, Sep 2024).
    let systemParam: string | Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }>;
    if (systemMsgs.length === 0) {
      systemParam = '';
    } else if (systemMsgs.length === 1) {
      // Single system message — use array form with cache_control.
      systemParam = [
        { type: 'text', text: systemMsgs[0].content, cache_control: { type: 'ephemeral' } },
      ];
    } else {
      // Multiple system messages (SOUL + skills + memories, etc.).
      // Mark the first (largest, most stable) block as cacheable; leave the
      // rest unmarked since they vary per-request.
      systemParam = systemMsgs.map((m, i) =>
        i === 0
          ? { type: 'text' as const, text: m.content, cache_control: { type: 'ephemeral' as const } }
          : { type: 'text' as const, text: m.content },
      );
    }

    const requestOpts: any = {
      model: params.model,
      max_tokens: params.maxTokens ?? 4096,
      system: systemParam,
      messages: otherMsgs.map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      })),
      temperature: params.temperature ?? 0.7,
    };
    if (opts?.signal) requestOpts.signal = opts.signal;

    const response = await client.messages.create(requestOpts);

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
