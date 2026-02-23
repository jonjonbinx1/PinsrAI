/**
 * soulLoader.ts — Loads and watches SOUL.md for an agent.
 * Supports hot-reloading via fs.watch.
 */

import * as fs from 'fs';
import { agentSoulPath } from './pinsrPaths';
import { getAgentLogger } from './logging';

export interface SoulContent {
  raw: string;
  loadedAt: Date;
}

export class SoulLoader {
  private agentId: string;
  private content: SoulContent | null = null;
  private watcher: fs.FSWatcher | null = null;
  private onReloadCallbacks: Array<(content: SoulContent) => void> = [];

  constructor(agentId: string) {
    this.agentId = agentId;
  }

  /** Load SOUL.md content from disk. */
  load(): SoulContent {
    const logger = getAgentLogger(this.agentId);
    const soulPath = agentSoulPath(this.agentId);

    if (!fs.existsSync(soulPath)) {
      logger.warn(`SOUL.md not found at ${soulPath}, using empty soul`);
      this.content = { raw: '', loadedAt: new Date() };
      return this.content;
    }

    try {
      const raw = fs.readFileSync(soulPath, 'utf-8');
      this.content = { raw, loadedAt: new Date() };
      logger.info(`Loaded SOUL.md (${raw.length} chars)`);

      // Warn when SOUL.md contains skill invocation syntax.  SOUL.md defines
      // *personality and rules*, not actions.  Skill markers inside SOUL.md
      // will be forwarded verbatim to the LLM as part of the system prompt and
      // may cause the model to emit unintended tool calls.
      const skillPattern = /\[SKILL:/i;
      if (skillPattern.test(raw)) {
        logger.warn(
          'SOUL.md contains [SKILL:...] invocation syntax. ' +
            'Skill invocations inside SOUL.md are not executed and may confuse the model. ' +
            'Move any skill instructions to the agent config or skill definitions.',
        );
      }

      return this.content;
    } catch (err) {
      logger.error(`Failed to load SOUL.md: ${err}`);
      this.content = { raw: '', loadedAt: new Date() };
      return this.content;
    }
  }

  /** Get current content (loads if not yet loaded). */
  getContent(): SoulContent {
    if (!this.content) {
      return this.load();
    }
    return this.content;
  }

  /** Start watching for changes to SOUL.md. */
  startWatching(): void {
    const logger = getAgentLogger(this.agentId);
    const soulPath = agentSoulPath(this.agentId);

    if (!fs.existsSync(soulPath)) return;

    try {
      this.watcher = fs.watch(soulPath, (eventType) => {
        if (eventType === 'change') {
          logger.info('SOUL.md changed, reloading...');
          const newContent = this.load();
          for (const cb of this.onReloadCallbacks) {
            try {
              cb(newContent);
            } catch (err) {
              logger.error(`SOUL.md reload callback error: ${err}`);
            }
          }
        }
      });
      logger.debug('Watching SOUL.md for changes');
    } catch (err) {
      logger.warn(`Failed to watch SOUL.md: ${err}`);
    }
  }

  /** Register a callback for when SOUL.md is reloaded. */
  onReload(callback: (content: SoulContent) => void): void {
    this.onReloadCallbacks.push(callback);
  }

  /** Stop watching. */
  stopWatching(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  /** Clean up. */
  dispose(): void {
    this.stopWatching();
    this.onReloadCallbacks = [];
    this.content = null;
  }
}
