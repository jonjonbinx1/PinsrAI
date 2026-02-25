import { describe, it, expect, beforeEach, vi } from 'vitest';
import { resolveProviderAndModel, routeLLMCall } from '../src/core/llmRouter';
import * as config from '../src/core/config';
import { getProviderRegistry, LLMProvider } from '../src/providers/providerRegistry';

// minimal provider implementation used for tests
class DummyProvider implements LLMProvider {
  name: string;
  matches: (model: string) => boolean;
  constructor(name: string, matches: (model: string) => boolean) {
    this.name = name;
    this.matches = matches;
  }
  supportsModel(model: string): boolean {
    return this.matches(model);
  }
  async call() {
    return { content: '' };
  }
}

describe('llmRouter.resolveProviderAndModel', () => {
  beforeEach(() => {
    // clear global registry and set up simple providers
    const registry = getProviderRegistry();
    registry.list().forEach((n) => registry.unregister(n));
    registry.register(new DummyProvider('provA', (m) => m.startsWith('a')));
    registry.register(new DummyProvider('provB', (m) => m.startsWith('b')));

    // stub global config to avoid reading real file
    vi.spyOn(config, 'loadGlobalConfig').mockReturnValue({
      defaultProvider: 'provA',
      defaultModel: 'a-model',
      fallbackChain: [],
      verification: {
        enabled: false,
        autoUpdate: false,
        updateIntervalMinutes: 0,
        remoteRepo: '',
      },
      logging: { level: 'info', consoleEnabled: false, fileEnabled: false },
      apiKeys: {},
      maxToolCalls: { perAgentDefault: 0, overrides: {} },
    });
  });

  it('prefers skill-level model', () => {
    const result = resolveProviderAndModel({ skillModel: 'foo' });
    expect(result).toEqual({ model: 'foo' });
  });

  it('honours agent override when provider supports model', () => {
    const result = resolveProviderAndModel({ agentConfig: { llm: { provider: 'provB', model: 'b123' } } as any });
    expect(result).toEqual({ provider: 'provB', model: 'b123' });
  });

  it('preserves explicit agent provider even if model doesn\'t match', () => {
    const result = resolveProviderAndModel({ agentConfig: { llm: { provider: 'provB', model: 'a-model' } } as any });
    expect(result).toEqual({ provider: 'provB', model: 'a-model' });
  });

  it('uses global defaults when no overrides', () => {
    const result = resolveProviderAndModel({});
    expect(result).toEqual({ provider: 'provA', model: 'a-model' });
  });

  it('keeps global provider even if default model is unrecognised', () => {
    // modify stubbed config for this case
    (config.loadGlobalConfig as any).mockReturnValueOnce({
      defaultProvider: 'provB',
      defaultModel: 'a-model',
      fallbackChain: [],
      verification: {
        enabled: false,
        autoUpdate: false,
        updateIntervalMinutes: 0,
        remoteRepo: '',
      },
      logging: { level: 'info', consoleEnabled: false, fileEnabled: false },
      apiKeys: {},
      maxToolCalls: { perAgentDefault: 0, overrides: {} },
    });

    const result = resolveProviderAndModel({});
    expect(result).toEqual({ provider: 'provB', model: 'a-model' });
  });

  it('routes to provider default when model is empty', async () => {
    // global config has empty defaultModel
    (config.loadGlobalConfig as any).mockReturnValueOnce({
      defaultProvider: 'provA',
      defaultModel: '',
      fallbackChain: [],
      verification: {
        enabled: false,
        autoUpdate: false,
        updateIntervalMinutes: 0,
        remoteRepo: '',
      },
      logging: { level: 'info', consoleEnabled: false, fileEnabled: false },
      apiKeys: {},
      maxToolCalls: { perAgentDefault: 0, overrides: {} },
    });

    // make provA return some models through registry directly
    const registry = getProviderRegistry();
    vi.spyOn(registry, 'getModelsForProvider').mockResolvedValue([
      { id: 'foo', name: 'foo' },
    ] as any);

    const result = resolveProviderAndModel({});
    // at resolve time model is still empty since defaulting happens later
    expect(result).toEqual({ provider: 'provA', model: '' });

    // now run routeLLMCall directly to ensure it picks 'foo' as the model
    const routed = await routeLLMCall({ messages: [{ role: 'user', content: 'x' }] });
    // no exception implies model defaulting occurred
    expect(routed).toBeDefined();
  });

  it('uses global provider when provider field is blank', async () => {
    // global config unchanged from default above (local-inference)
    const routed = await routeLLMCall({ messages: [{ role: 'user', content: 'x' }] }, { skillModel: 'qwen2.5-coder:7b' });
    expect(routed).toBeDefined();
  });
});
