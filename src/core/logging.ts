/**
 * logging.ts — Centralized logging with per-agent log files and console output.
 * Uses winston with daily rotating files.
 */

import * as winston from 'winston';
import * as path from 'path';
import { agentLogsDir, ensureDir } from './pinsrPaths';
import { GlobalConfig } from './config';

// We dynamically require this to avoid issues if the package isn't installed yet
let DailyRotateFile: any;
try {
  DailyRotateFile = require('winston-daily-rotate-file');
} catch {
  // Will fallback to file transport without rotation
}

const loggers = new Map<string, winston.Logger>();

/**
 * Create or retrieve a logger for a specific agent.
 * Each agent gets its own rotating log files.
 */
export function getAgentLogger(agentId: string, config?: GlobalConfig): winston.Logger {
  if (loggers.has(agentId)) {
    return loggers.get(agentId)!;
  }

  const logDir = agentLogsDir(agentId);
  ensureDir(logDir);

  const level = config?.logging?.level ?? 'info';
  const consoleEnabled = config?.logging?.consoleEnabled ?? true;
  const fileEnabled = config?.logging?.fileEnabled ?? true;

  const transports: winston.transport[] = [];

  if (consoleEnabled) {
    transports.push(
      new winston.transports.Console({
        format: winston.format.combine(
          winston.format.colorize(),
          winston.format.timestamp({ format: 'HH:mm:ss' }),
          winston.format.printf(({ timestamp, level, message, ...meta }) => {
            const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
            return `[${timestamp}] [${agentId}] ${level}: ${message}${metaStr}`;
          }),
        ),
      }),
    );
  }

  if (fileEnabled) {
    if (DailyRotateFile) {
      transports.push(
        new DailyRotateFile({
          dirname: logDir,
          filename: 'agent-%DATE%.log',
          datePattern: 'YYYY-MM-DD',
          maxSize: '20m',
          maxFiles: '14d',
          format: winston.format.combine(
            winston.format.timestamp(),
            winston.format.json(),
          ),
        }),
      );
    } else {
      transports.push(
        new winston.transports.File({
          filename: path.join(logDir, 'agent.log'),
          maxsize: 20 * 1024 * 1024,
          maxFiles: 5,
          format: winston.format.combine(
            winston.format.timestamp(),
            winston.format.json(),
          ),
        }),
      );
    }

    // Separate error log
    transports.push(
      new winston.transports.File({
        filename: path.join(logDir, 'error.log'),
        level: 'error',
        maxsize: 10 * 1024 * 1024,
        maxFiles: 5,
        format: winston.format.combine(
          winston.format.timestamp(),
          winston.format.json(),
        ),
      }),
    );
  }

  const logger = winston.createLogger({
    level,
    defaultMeta: { agentId },
    transports,
  });

  loggers.set(agentId, logger);
  return logger;
}

/**
 * Get a system-level logger (not tied to a specific agent).
 */
export function getSystemLogger(config?: GlobalConfig): winston.Logger {
  return getAgentLogger('_system', config);
}

/**
 * Remove a logger from the cache (e.g., when an agent is stopped).
 */
export function removeLogger(agentId: string): void {
  const logger = loggers.get(agentId);
  if (logger) {
    logger.close();
    loggers.delete(agentId);
  }
}
