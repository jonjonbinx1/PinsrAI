/**
 * embeddingClient.ts — Provider-agnostic embedding wrapper.
 * Loads credentials via secretsManager, calls embedding APIs,
 * and supports a mock mode for testing.
 *
 * Security: Never log API keys or raw credentials.
 */

import { EmbeddingClient } from './memoryTypes';
import { getSecretsManager } from './secretsManager';

// ─── Mock Embedding Client ──────────────────────────────────────────────────

const MOCK_DIMENSIONS = 128;

/**
 * Deterministic mock embedding based on content hash.
 * Produces a normalized vector of MOCK_DIMENSIONS length.
 */
export class MockEmbeddingClient implements EmbeddingClient {
  dimensions(): number {
    return MOCK_DIMENSIONS;
  }

  async embed(text: string): Promise<number[]> {
    // Simple deterministic hash-based embedding for testing
    const vec = new Array(MOCK_DIMENSIONS).fill(0);
    for (let i = 0; i < text.length; i++) {
      vec[i % MOCK_DIMENSIONS] += text.charCodeAt(i);
    }
    // Normalize
    const mag = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
    return vec.map((v) => v / mag);
  }
}

// ─── OpenAI Embedding Client ────────────────────────────────────────────────

const OPENAI_EMBEDDING_MODEL = 'text-embedding-3-small';
const OPENAI_DIMENSIONS = 1536;

export class OpenAIEmbeddingClient implements EmbeddingClient {
  private apiKey: string;
  private model: string;

  constructor(apiKey: string, model?: string) {
    this.apiKey = apiKey;
    this.model = model ?? OPENAI_EMBEDDING_MODEL;
  }

  dimensions(): number {
    return OPENAI_DIMENSIONS;
  }

  async embed(text: string): Promise<number[]> {
    const response = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        input: text,
        model: this.model,
      }),
    });

    if (!response.ok) {
      throw new Error(`OpenAI embedding request failed: ${response.status} ${response.statusText}`);
    }

    const data = (await response.json()) as any;
    return data.data[0].embedding;
  }
}

// ─── Factory ─────────────────────────────────────────────────────────────────

/**
 * Create an embedding client using secretsManager.
 * Falls back to null if no embedding provider is configured.
 * Use `mock: true` for testing.
 */
export async function createEmbeddingClient(options?: {
  mock?: boolean;
}): Promise<EmbeddingClient | null> {
  if (options?.mock) {
    return new MockEmbeddingClient();
  }

  const secrets = getSecretsManager();

  // Try OpenAI first
  const openaiSecrets = await secrets.get('openai');
  if (openaiSecrets?.apiKey) {
    return new OpenAIEmbeddingClient(openaiSecrets.apiKey);
  }

  // No embedding provider configured
  return null;
}
