/**
 * discordClientManager.ts — Manages multiple Discord bot clients.
 * Each agent can have its own bot token or share one.
 */

import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
} from 'discord.js';
import { getSystemLogger } from '../core/logging';

export interface DiscordClientEntry {
  token: string;
  client: Client;
  agentIds: Set<string>;
  ready: boolean;
}

export class DiscordClientManager {
  private clients = new Map<string, DiscordClientEntry>();
  private logger = getSystemLogger();

  /**
   * Get or create a Discord client for a given token.
   * Multiple agents can share the same token/client.
   */
  async getOrCreateClient(token: string, agentId: string): Promise<Client> {
    // Use token hash as key to avoid storing raw tokens in keys
    const key = this.tokenKey(token);

    if (this.clients.has(key)) {
      const entry = this.clients.get(key)!;
      entry.agentIds.add(agentId);
      if (!entry.ready) {
        await this.waitForReady(entry.client);
      }
      return entry.client;
    }

    this.logger.info(`Creating new Discord client for agent ${agentId}`);

    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel, Partials.Message],
    });

    const entry: DiscordClientEntry = {
      token,
      client,
      agentIds: new Set([agentId]),
      ready: false,
    };

    // Handle ready event
    client.once(Events.ClientReady, (c) => {
      entry.ready = true;
      this.logger.info(`Discord bot ready: ${c.user?.tag}`);
    });

    // Handle errors
    client.on(Events.Error, (err) => {
      this.logger.error(`Discord client error: ${err.message}`);
    });

    // Handle disconnects with auto-reconnect
    client.on(Events.ShardDisconnect, (event, shardId) => {
      this.logger.warn(`Discord shard ${shardId} disconnected. Will auto-reconnect.`);
    });

    client.on(Events.ShardReconnecting, (shardId) => {
      this.logger.info(`Discord shard ${shardId} reconnecting...`);
    });

    this.clients.set(key, entry);

    // Login
    try {
      await client.login(token);
    } catch (err) {
      this.logger.error(`Failed to login Discord bot: ${err}`);
      this.clients.delete(key);
      throw err;
    }

    return client;
  }

  /**
   * Disconnect a specific agent from its Discord client.
   * If no agents remain, destroy the client.
   */
  async disconnectAgent(token: string, agentId: string): Promise<void> {
    const key = this.tokenKey(token);
    const entry = this.clients.get(key);
    if (!entry) return;

    entry.agentIds.delete(agentId);
    if (entry.agentIds.size === 0) {
      this.logger.info('No agents using Discord client, destroying...');
      try {
        entry.client.destroy();
      } catch {}
      this.clients.delete(key);
    }
  }

  /**
   * Register slash commands for a bot.
   */
  async registerSlashCommands(
    token: string,
    clientId: string,
    commands: SlashCommandBuilder[],
  ): Promise<void> {
    const rest = new REST({ version: '10' }).setToken(token);
    try {
      await rest.put(Routes.applicationCommands(clientId), {
        body: commands.map((c) => c.toJSON()),
      });
      this.logger.info(`Registered ${commands.length} slash commands`);
    } catch (err) {
      this.logger.error(`Failed to register slash commands: ${err}`);
    }
  }

  /**
   * Destroy all Discord clients.
   */
  async destroyAll(): Promise<void> {
    for (const [key, entry] of this.clients) {
      try {
        entry.client.destroy();
      } catch {}
    }
    this.clients.clear();
  }

  private tokenKey(token: string): string {
    // Use first/last chars as an identifier (avoids storing full token)
    return `${token.slice(0, 8)}...${token.slice(-8)}`;
  }

  private waitForReady(client: Client, timeoutMs: number = 15000): Promise<void> {
    return new Promise((resolve, reject) => {
      if (client.isReady()) {
        resolve();
        return;
      }
      const timer = setTimeout(() => reject(new Error('Discord client ready timeout')), timeoutMs);
      client.once(Events.ClientReady, () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/** Singleton manager */
let _manager: DiscordClientManager | null = null;

export function getDiscordClientManager(): DiscordClientManager {
  if (!_manager) {
    _manager = new DiscordClientManager();
  }
  return _manager;
}
