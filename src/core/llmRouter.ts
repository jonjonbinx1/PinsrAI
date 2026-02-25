/**
 * llmRouter.ts — Routes LLM calls through the provider system with fallback chains.
 * 
 * Resolution order: Skill model → Agent model → Global default model.
 * On failure, traverses the configured fallback chain.
 */

import { loadGlobalConfig, AgentConfig, FallbackEntry } from './config';
import { getProviderRegistry, LLMCallParams, LLMCallResult } from '../providers/providerRegistry';
import { getSystemLogger } from './logging';
import { preferHighContextModels } from './tokenizer';

const logger = getSystemLogger();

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
export function resolveProviderAndModel(ctx: RoutingContext): { provider?: string; model: string } {
  const globalConfig = loadGlobalConfig();

  // Skill-level override
  if (ctx.skillModel) {
    return { model: ctx.skillModel };
  }

  // Agent-level override
  if (ctx.agentConfig?.llm?.model) {
    const mdl = ctx.agentConfig.llm.model;
    const prov = ctx.agentConfig.llm.provider;
    if (prov) {
      const registry = getProviderRegistry();
      const providerObj = registry.get(prov);
      if (providerObj && !providerObj.supportsModel(mdl)) {
        logger.warn(
          `Agent override model "${mdl}" does not appear to be supported by provider "${prov}"; ` +
            `routing will still send the call to that provider`,
        );
      }
      // always return the explicit provider when one is given
      return { provider: prov, model: mdl };
    }
    // provider not specified, just return model and let routing resolve by prefix
    return { model: mdl };
  }

  // Global default
  if (globalConfig.defaultModel) {
    const prov = globalConfig.defaultProvider;
    const registry = getProviderRegistry();
    const providerObj = registry.get(prov);
    if (providerObj && !providerObj.supportsModel(globalConfig.defaultModel)) {
      logger.warn(
        `Global default model "${globalConfig.defaultModel}" is not recognised ` +
          `by provider "${prov}"; call will still go to that provider`,
      );
    }
    return { provider: prov, model: globalConfig.defaultModel };
  }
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

  // Primary entry - if no provider was resolved, fall back to the global default
  const effectiveProvider = primaryProvider || globalConfig.defaultProvider || '';
  chain.push({
    provider: effectiveProvider,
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
  signal?: AbortSignal,
): Promise<LLMCallResult> {
  const logger = getSystemLogger();
  const registry = getProviderRegistry();
  let { provider: primaryProviderName, model: primaryModel } = resolveProviderAndModel(ctx);

  // If the chosen provider doesn't have an explicit model (i.e. user picked
  // "use provider default" in the UI), attempt to query the provider for its
  // advertised models and use the first one.  This allows a sensible model to
  // be picked instead of immediately failing with "missing model".
  if (primaryProviderName && !primaryModel) {
    try {
      const available = await registry.getModelsForProvider(primaryProviderName);
      if (available && available.length > 0) {
        const first = available[0];
        primaryModel = (first.id || first.name) as string;
        logger.info(
          `[LLMRouter] no model specified; defaulting to first model ` +
            `"${primaryModel}" for provider "${primaryProviderName}"`,
        );
      }
    } catch (err) {
      logger.warn(`Failed to fetch models for provider ${primaryProviderName}: ${err}`);
    }
  }

  const chain = buildFallbackChain(primaryProviderName, primaryModel);

  // Gap 12 — Adaptive Context Strategy: when the current message payload is
  // approaching the primary model's context window limit (75 % by default),
  // re-order the fallback chain so that models with LARGER context windows are
  // tried first.  This allows seamless promotion to a higher-context model
  // (e.g., gpt-4-turbo → o1) rather than waiting for a provider failure.
  const prioritisedChain = preferHighContextModels(
    chain,
    params.messages as Array<{ role: string; content: string }>,
  );
  if (prioritisedChain[0]?.model !== chain[0]?.model) {
    logger.info(
      `[LLMRouter] Context pressure detected — promoting to higher-context model ` +
        `"${prioritisedChain[0]?.model}" (was "${chain[0]?.model}")`,
    );
  }

  let lastError: Error | null = null;

  logger.debug(`LLM routing chain: ${JSON.stringify(prioritisedChain)}`);
  // log the incoming request messages when at debug level
  if (logger.isLevelEnabled && typeof logger.isLevelEnabled === 'function' ? logger.isLevelEnabled('debug') : logger.level === 'debug') {
    try {
      logger.debug(`LLM request messages: ${JSON.stringify(params.messages)}`);
    } catch {
      logger.debug('LLM request messages: <unserializable>');
    }
  }

  for (const entry of prioritisedChain) {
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
        const result = await provider.call({ ...params, model: entry.model }, { signal });
        logger.debug(`Provider ${provider.name}/${entry.model} returned successfully`);
        if (logger.isLevelEnabled && typeof logger.isLevelEnabled === 'function' ? logger.isLevelEnabled('debug') : logger.level === 'debug') {
          try {
            logger.debug(`LLM response: ${result.content}`);
          } catch {
            logger.debug('LLM response: <unserializable>');
          }
        }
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
