/**
 * discordAgentBinding.ts — Binds Discord events to specific agents.
 * Routes incoming messages/commands to the appropriate AgentInstance.
 */

import { Client, Events, Message, Interaction, ChannelType } from 'discord.js';
import { AgentInstance } from '../core/agentInstance';
import { AgentConfig, DiscordConfig } from '../core/config';
import { getDiscordClientManager } from './discordClientManager';
import { getAgentLogger } from '../core/logging';
import * as winston from 'winston';

export class DiscordAgentBinding {
  private agent: AgentInstance;
  private config: AgentConfig;
  private discordConfig: DiscordConfig;
  private client: Client | null = null;
  private logger: winston.Logger;
  private messageHandler: ((message: Message) => void) | null = null;
  private interactionHandler: ((interaction: Interaction) => void) | null = null;

  constructor(agent: AgentInstance, config: AgentConfig) {
    this.agent = agent;
    this.config = config;
    this.discordConfig = config.discord;
    this.logger = getAgentLogger(agent.id);
  }

  /**
   * Start listening for Discord events for this agent.
   */
  async start(): Promise<void> {
    if (!this.discordConfig.enabled || !this.discordConfig.botToken) {
      this.logger.info('Discord integration disabled or no bot token configured');
      return;
    }

    const manager = getDiscordClientManager();
    this.client = await manager.getOrCreateClient(this.discordConfig.botToken, this.agent.id);

    // Set up message handler
    this.messageHandler = (message: Message) => this.handleMessage(message);
    this.client.on(Events.MessageCreate, this.messageHandler);

    // Set up interaction handler for slash commands
    if (this.discordConfig.useSlashCommands) {
      this.interactionHandler = (interaction: Interaction) => this.handleInteraction(interaction);
      this.client.on(Events.InteractionCreate, this.interactionHandler);
    }

    this.logger.info('Discord binding started');
  }

  /**
   * Stop listening for Discord events.
   */
  async stop(): Promise<void> {
    if (this.client) {
      if (this.messageHandler) {
        this.client.off(Events.MessageCreate, this.messageHandler);
      }
      if (this.interactionHandler) {
        this.client.off(Events.InteractionCreate, this.interactionHandler);
      }

      const manager = getDiscordClientManager();
      await manager.disconnectAgent(this.discordConfig.botToken, this.agent.id);
      this.client = null;
    }
    this.logger.info('Discord binding stopped');
  }

  /**
   * Handle an incoming Discord message.
   */
  private async handleMessage(message: Message): Promise<void> {
    // Ignore bot messages
    if (message.author.bot) return;

    // Check if this message is relevant for this agent
    if (!this.shouldHandleMessage(message)) return;

    try {
      this.logger.info(
        `Discord message from ${message.author.tag}: ${message.content.substring(0, 100)}`,
      );

      // Show typing indicator
      if (message.channel && 'sendTyping' in message.channel) {
        await (message.channel as any).sendTyping();
      }

      // Process the message through the agent
      const response = await this.agent.processMessage(message.content);

      // Send response (split if too long for Discord)
      await this.sendResponse(message, response);
    } catch (err) {
      this.logger.error(`Error handling Discord message: ${err}`);
      try {
        await message.reply('Sorry, I encountered an error processing your message.');
      } catch {}
    }
  }

  /**
   * Handle a slash command interaction.
   */
  private async handleInteraction(interaction: Interaction): Promise<void> {
    if (!interaction.isChatInputCommand()) return;

    const commandName = interaction.commandName;
    if (commandName !== 'ask' && commandName !== 'chat') return;

    const input = interaction.options.getString('message') || '';

    try {
      await interaction.deferReply();
      const response = await this.agent.processMessage(input);

      // Split long responses
      if (response.length <= 2000) {
        await interaction.editReply(response);
      } else {
        await interaction.editReply(response.substring(0, 2000));
        // Send remaining as follow-up
        const chunks = this.splitMessage(response.substring(2000));
        for (const chunk of chunks) {
          await interaction.followUp(chunk);
        }
      }
    } catch (err) {
      this.logger.error(`Error handling slash command: ${err}`);
      try {
        await interaction.editReply('Sorry, I encountered an error.');
      } catch {}
    }
  }

  /**
   * Determine if this message should be handled by this agent.
   */
  private shouldHandleMessage(message: Message): boolean {
    const mode = this.discordConfig.mode;
    const isDM = message.channel.type === ChannelType.DM;

    if (mode === 'dm-only' && !isDM) return false;
    if (mode === 'server-only' && isDM) return false;

    if (!isDM) {
      // Check server allowlist
      if (
        this.discordConfig.allowedServers.length > 0 &&
        message.guild &&
        !this.discordConfig.allowedServers.includes(message.guild.id)
      ) {
        return false;
      }

      // Check channel allowlist
      if (
        this.discordConfig.allowedChannels.length > 0 &&
        !this.discordConfig.allowedChannels.includes(message.channel.id)
      ) {
        return false;
      }

      // In server mode, only respond if mentioned or prefixed
      if (!message.mentions.has(this.client!.user!.id)) {
        return false;
      }
    }

    return true;
  }

  /**
   * Send a response, splitting into chunks if needed.
   */
  private async sendResponse(originalMessage: Message, response: string): Promise<void> {
    const chunks = this.splitMessage(response);
    for (let i = 0; i < chunks.length; i++) {
      if (i === 0) {
        await originalMessage.reply(chunks[i]);
      } else if ('send' in originalMessage.channel) {
        await (originalMessage.channel as any).send(chunks[i]);
      }
    }
  }

  /**
   * Split a message into Discord-safe chunks (max 2000 chars).
   */
  private splitMessage(content: string, maxLength: number = 2000): string[] {
    if (content.length <= maxLength) return [content];

    const chunks: string[] = [];
    let remaining = content;

    while (remaining.length > 0) {
      if (remaining.length <= maxLength) {
        chunks.push(remaining);
        break;
      }

      // Try to split at a newline
      let splitIdx = remaining.lastIndexOf('\n', maxLength);
      if (splitIdx <= 0) {
        // Try to split at a space
        splitIdx = remaining.lastIndexOf(' ', maxLength);
      }
      if (splitIdx <= 0) {
        splitIdx = maxLength;
      }

      chunks.push(remaining.substring(0, splitIdx));
      remaining = remaining.substring(splitIdx).trimStart();
    }

    return chunks;
  }
}
