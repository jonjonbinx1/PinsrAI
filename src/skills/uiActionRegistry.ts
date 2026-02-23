/**
 * uiActionRegistry.ts — Harness-side registry for declarative UI action buttons.
 *
 * Skills may declare action buttons in their UI schema (type: 'action', actionId: '...').
 * The harness — NOT the skill — defines what each actionId actually does.
 *
 * This decouples skill declarations from renderer behavior:
 *   - Skill:   "I want a button with actionId 'test-api-key'"
 *   - Harness: "When 'test-api-key' is invoked for skill X, do Y"
 *
 * Registration is done at startup in electron-main.ts; no untrusted code runs.
 */

export interface UiActionContext {
  /** The name of the skill that owns the button */
  skillName: string;
  /** Current merged config values for the skill */
  config: Record<string, unknown>;
  /** Optional agent scope (null = global context) */
  agentId: string | null;
}

export interface UiActionResult {
  /** Whether the action succeeded */
  success: boolean;
  /** Human-readable message to display to the user */
  message: string;
  /** Optional structured data (for future use) */
  data?: Record<string, unknown>;
}

export type UiActionHandler = (ctx: UiActionContext) => Promise<UiActionResult>;

// ─── Registry Singleton ───────────────────────────────────────────────────────

class UiActionRegistry {
  private readonly handlers = new Map<string, UiActionHandler>();

  /**
   * Register a handler for a given actionId.
   * Overwrites any existing registration with the same id.
   */
  register(actionId: string, handler: UiActionHandler): void {
    this.handlers.set(actionId, handler);
  }

  /**
   * Invoke a registered handler by actionId.
   * Returns a failure result if the actionId is not registered rather than throwing.
   */
  async invoke(actionId: string, ctx: UiActionContext): Promise<UiActionResult> {
    const handler = this.handlers.get(actionId);
    if (!handler) {
      return {
        success: false,
        message: `No action registered for id "${actionId}". Contact the harness maintainer.`,
      };
    }
    try {
      return await handler(ctx);
    } catch (err) {
      return {
        success: false,
        message: `Action "${actionId}" threw an error: ${(err as Error).message ?? err}`,
      };
    }
  }

  /** Returns true if an actionId has a registered handler */
  has(actionId: string): boolean {
    return this.handlers.has(actionId);
  }

  /** List all registered actionIds (for diagnostics) */
  list(): string[] {
    return [...this.handlers.keys()];
  }
}

// Export a process-scoped singleton
export const uiActionRegistry = new UiActionRegistry();

// ─── Built-in Action Registrations ───────────────────────────────────────────

/**
 * Register the built-in harness actions.
 * Called once from electron-main.ts at startup so they are always available.
 *
 * Skill-specific actions (e.g. "test-openai-key") must be registered in
 * electron-main.ts by the harness developer — never by skill code.
 */
export function registerBuiltinActions(): void {
  // Generic connection test: reads a configured endpoint and GETs it.
  uiActionRegistry.register('ping-endpoint', async (ctx) => {
    const url = ctx.config['endpoint'] as string | undefined;
    if (!url) {
      return { success: false, message: 'No "endpoint" configured for this skill.' };
    }
    try {
      const { net } = await import('electron');
      return new Promise<UiActionResult>((resolve) => {
        const req = net.request({ method: 'GET', url });
        req.on('response', (res) => {
          resolve({
            success: res.statusCode >= 200 && res.statusCode < 400,
            message: `HTTP ${res.statusCode} from ${url}`,
          });
        });
        req.on('error', (err) => {
          resolve({ success: false, message: `Request failed: ${err.message}` });
        });
        req.end();
      });
    } catch (err) {
      return { success: false, message: `Could not reach ${url}: ${(err as Error).message}` };
    }
  });

  // Verify that an API key field resolves to a non-empty value.
  uiActionRegistry.register('verify-api-key', async (ctx) => {
    const key = ctx.config['apiKey'] as string | undefined
      ?? ctx.config['api_key'] as string | undefined;
    if (!key || key.trim() === '') {
      return { success: false, message: 'API key is not configured.' };
    }
    return { success: true, message: 'API key is present (format not verified by harness).' };
  });
}
