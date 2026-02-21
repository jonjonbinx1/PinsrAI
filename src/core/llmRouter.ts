/**
 * llmRouter.ts — Routes LLM calls through the provider system with fallback chains.
 * 
 * Resolution order: Skill model → Agent model → Global default model.
 * On failure, traverses the configured fallback chain.
 */

import { loadGlobalConfig, AgentConfig, FallbackEntry } from './config';
import { getProviderRegistry, LLMCallParams, LLMCallResult } from '../providers/providerRegistry';
import { getSystemLogger } from './logging';

export interface RoutingContext {
  /** Agent config (optional — used for agent-level model override) */
  agentConfig?: AgentConfig;
  /** Skill-level model override from skill.md frontmatter */
  skillModel?: string;
}

/**
 * Resolve the effective provider + model for a given context.
 * Priority: skill → agent → global.
 */
function resolveProviderAndModel(ctx: RoutingContext): { provider?: string; model: string } {
  const globalConfig = loadGlobalConfig();

  // Skill-level override
  if (ctx.skillModel) {
    return { model: ctx.skillModel };
  }

  // Agent-level override
  if (ctx.agentConfig?.llm?.model) {
    return {
      provider: ctx.agentConfig.llm.provider,
      model: ctx.agentConfig.llm.model,
    };
  }

  // Global default
  return {
    provider: globalConfig.defaultProvider,
    model: globalConfig.defaultModel,
  };
}

/**
 * Build the full fallback chain: primary choice first, then global fallback entries.
 */
function buildFallbackChain(
  primaryProvider: string | undefined,
  primaryModel: string,
): FallbackEntry[] {
  const globalConfig = loadGlobalConfig();
  const chain: FallbackEntry[] = [];

  // Primary entry
  chain.push({
    provider: primaryProvider || '',
    model: primaryModel,
  });

  // Append global fallback chain entries (skip duplicates)
  for (const entry of globalConfig.fallbackChain) {
    const isDuplicate = chain.some(
      (e) => e.provider === entry.provider && e.model === entry.model,
    );
    if (!isDuplicate) {
      chain.push(entry);
    }
  }

  return chain;
}

/**
 * Route an LLM call through the provider system with fallback.
 */
export async function routeLLMCall(
  params: Omit<LLMCallParams, 'model'>,
  ctx: RoutingContext = {},
): Promise<LLMCallResult> {
  const logger = getSystemLogger();
  const registry = getProviderRegistry();
  const { provider: primaryProviderName, model: primaryModel } = resolveProviderAndModel(ctx);
  const chain = buildFallbackChain(primaryProviderName, primaryModel);

  let lastError: Error | null = null;

  logger.debug(`LLM routing chain: ${JSON.stringify(chain)}`);

  for (const entry of chain) {
    try {
      // Find the provider: by explicit name, or by model support
      let provider = entry.provider ? registry.get(entry.provider) : undefined;
      logger.debug(`Attempting routing entry: provider="${entry.provider}" model="${entry.model}"`);
      if (!provider) {
        provider = registry.findForModel(entry.model);
        if (provider) logger.debug(`Found provider by model: ${provider.name} for model "${entry.model}"`);
      }
      if (!provider) {
        logger.warn(`No provider found for model "${entry.model}" (provider: "${entry.provider}")`);
        continue;
      }

      logger.info(`Routing LLM call to ${provider.name}/${entry.model}`);
      try {
        const result = await provider.call({ ...params, model: entry.model });
        logger.debug(`Provider ${provider.name}/${entry.model} returned successfully`);
        return result;
      } catch (provErr) {
        const pe = provErr instanceof Error ? provErr : new Error(String(provErr));
        logger.warn(`Provider ${provider.name}/${entry.model} threw: ${pe.message}`);
        logger.debug(pe.stack || String(pe));
        // let outer catch handle setting lastError and continue
        throw pe;
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      logger.warn(
        `Provider ${entry.provider}/${entry.model} failed: ${lastError.message}. Trying next in fallback chain.`,
      );
    }
  }

  throw new Error(
    `All providers in fallback chain failed. Last error: ${lastError?.message ?? 'unknown'}`,
  );
}

/**
 * Initialize the provider registry with built-in providers and load custom ones.
 */
export async function initializeProviders(): Promise<void> {
  const registry = getProviderRegistry();

  // Register built-in providers
  const { OpenAIProvider } = require('../providers/openaiProvider');
  const { AnthropicProvider } = require('../providers/anthropicProvider');

  registry.register(new OpenAIProvider());
  registry.register(new AnthropicProvider());

  // Load custom providers from ~/.pinsrAI/providers/
  await registry.loadCustomProviders();
}
