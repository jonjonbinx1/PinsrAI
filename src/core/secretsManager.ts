/**
 * secretsManager.ts — Secure secrets storage for API keys and credentials.
 * Stores secrets at ~/.pinsrAI/secrets/<provider>.json with restricted permissions.
 *
 * SECURITY: API keys and credentials must NEVER be logged or written to stdout.
 * Embedding providers (e.g., OpenAI) load secrets through this manager and must
 * treat returned values as opaque — never pass them to logging, audit, or telemetry.
 *
 * Usage:
 *   const secrets = getSecretsManager();
 *   await secrets.set('tavily', { apiKey: 'tvly-...' });
 *   const creds = await secrets.get('tavily');  // { apiKey: 'tvly-...' }
 *   const providers = await secrets.list();     // ['tavily']
 *   await secrets.remove('tavily');
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ensureDir } from './pinsrPaths';

const SECRETS_DIR = path.join(os.homedir(), '.pinsrAI', 'secrets');

/**
 * Sanitize provider name to prevent path traversal and invalid characters.
 */
function sanitizeProvider(provider: string): string {
  const safe = provider.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safe) throw new Error(`Invalid provider name: "${provider}"`);
  return safe;
}

/**
 * Resolve the path to a secret file for a given provider.
 */
function secretPath(provider: string): string {
  return path.join(SECRETS_DIR, `${sanitizeProvider(provider)}.json`);
}

export class SecretsManager {
  constructor() {
    ensureDir(SECRETS_DIR);
  }

  /**
   * Get secrets for a provider.
   * Returns parsed JSON object or null if not found.
   */
  async get(provider: string): Promise<Record<string, any> | null> {
    const filePath = secretPath(provider);
    if (!fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  /**
   * Store secrets for a provider.
   * Sets user-only file permissions (0o600) on Unix systems.
   */
  async set(provider: string, data: Record<string, any>): Promise<void> {
    ensureDir(SECRETS_DIR);
    const filePath = secretPath(provider);
    const content = JSON.stringify(data, null, 2);
    fs.writeFileSync(filePath, content, { encoding: 'utf-8', mode: 0o600 });
    // On Unix, ensure owner-only permissions
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        /* best effort */
      }
    }
  }

  /**
   * List all stored secret provider names.
   */
  async list(): Promise<string[]> {
    ensureDir(SECRETS_DIR);
    if (!fs.existsSync(SECRETS_DIR)) return [];
    return fs
      .readdirSync(SECRETS_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.replace('.json', ''));
  }

  /**
   * Remove secrets for a provider.
   */
  async remove(provider: string): Promise<void> {
    const filePath = secretPath(provider);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
}

/** Singleton instance */
let _instance: SecretsManager | null = null;

export function getSecretsManager(): SecretsManager {
  if (!_instance) {
    _instance = new SecretsManager();
  }
  return _instance;
}
