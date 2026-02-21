#!/usr/bin/env node
'use strict';

/**
 * fs-skill/run.js — File System Skill
 *
 * PinsrAI subprocess protocol:
 *   Input:  { "action": "readFile|writeFile|appendFile|deleteFile|listDirectory|stat",
 *             "params": { "path": "...", "content": "...", "encoding": "utf8" },
 *             "context": { "agentId": "...", "cwd": "..." } }
 *   Output: { "success": true, "output": {...}, "error": null, "metadata": {...} }
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const PINSR_ROOT = path.join(os.homedir(), '.pinsrAI');
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB default write limit
const MAX_READ_SIZE = 50 * 1024 * 1024; // 50 MB default read limit

// ─── Logging ────────────────────────────────────────────────────────────────

function ensureDirSync(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function getLogPath(agentId) {
  const logDir = path.join(PINSR_ROOT, 'agents', agentId, 'logs', 'skills');
  ensureDirSync(logDir);
  return path.join(logDir, 'fs-skill.log');
}

function log(agentId, level, message) {
  try {
    if (!agentId || agentId === '_unknown') return;
    const logPath = getLogPath(agentId);
    const entry = `[${new Date().toISOString()}] [${level}] ${message}\n`;
    fs.appendFileSync(logPath, entry);
  } catch { /* don't let logging break the skill */ }
}

// ─── Response helpers ───────────────────────────────────────────────────────

function respond(success, output, error, metadata = {}) {
  const result = JSON.stringify({ success, output, error, metadata });
  process.stdout.write(result + '\n');
  process.exit(success ? 0 : 1);
}

// ─── Path security ──────────────────────────────────────────────────────────

function resolveSafePath(relativePath, workspaceRoot) {
  // Normalize and resolve the path relative to the workspace root
  const resolved = path.resolve(workspaceRoot, relativePath);
  const normalizedRoot = path.resolve(workspaceRoot);

  // Ensure resolved path is inside workspace root
  if (!resolved.startsWith(normalizedRoot + path.sep) && resolved !== normalizedRoot) {
    return { safe: false, resolved: null, error: `Path traversal denied: "${relativePath}" resolves outside workspace` };
  }

  return { safe: true, resolved, error: null };
}

// ─── Action handlers ────────────────────────────────────────────────────────

async function handleReadFile(params, workspaceRoot, agentId) {
  const { path: filePath, encoding = 'utf8' } = params;
  if (!filePath) return respond(false, null, 'Missing required param: path');

  const { safe, resolved, error } = resolveSafePath(filePath, workspaceRoot);
  if (!safe) return respond(false, null, error);

  if (!fs.existsSync(resolved)) {
    return respond(false, null, `File not found: ${filePath}`);
  }

  const stats = fs.statSync(resolved);
  if (stats.size > MAX_READ_SIZE) {
    return respond(false, null, `File too large: ${stats.size} bytes (max ${MAX_READ_SIZE})`);
  }

  log(agentId, 'DEBUG', `readFile: ${resolved} (${stats.size} bytes)`);
  const content = fs.readFileSync(resolved, encoding);

  respond(true, { content, path: filePath }, null, {
    size: stats.size,
    mtime: stats.mtime.toISOString(),
    encoding,
  });
}

async function handleWriteFile(params, workspaceRoot, agentId) {
  const { path: filePath, content, encoding = 'utf8' } = params;
  if (!filePath) return respond(false, null, 'Missing required param: path');
  if (content === undefined || content === null) return respond(false, null, 'Missing required param: content');

  const { safe, resolved, error } = resolveSafePath(filePath, workspaceRoot);
  if (!safe) return respond(false, null, error);

  const contentBuffer = Buffer.from(content, encoding);
  if (contentBuffer.length > MAX_FILE_SIZE) {
    return respond(false, null, `Content too large: ${contentBuffer.length} bytes (max ${MAX_FILE_SIZE})`);
  }

  // Ensure parent directory exists
  const parentDir = path.dirname(resolved);
  ensureDirSync(parentDir);

  log(agentId, 'DEBUG', `writeFile: ${resolved} (${contentBuffer.length} bytes)`);
  fs.writeFileSync(resolved, content, encoding);

  const stats = fs.statSync(resolved);
  respond(true, { path: filePath, bytesWritten: contentBuffer.length }, null, {
    size: stats.size,
    mtime: stats.mtime.toISOString(),
  });
}

async function handleAppendFile(params, workspaceRoot, agentId) {
  const { path: filePath, content, encoding = 'utf8' } = params;
  if (!filePath) return respond(false, null, 'Missing required param: path');
  if (content === undefined || content === null) return respond(false, null, 'Missing required param: content');

  const { safe, resolved, error } = resolveSafePath(filePath, workspaceRoot);
  if (!safe) return respond(false, null, error);

  const contentBuffer = Buffer.from(content, encoding);
  if (contentBuffer.length > MAX_FILE_SIZE) {
    return respond(false, null, `Content too large: ${contentBuffer.length} bytes (max ${MAX_FILE_SIZE})`);
  }

  // Ensure parent directory exists
  ensureDirSync(path.dirname(resolved));

  log(agentId, 'DEBUG', `appendFile: ${resolved} (${contentBuffer.length} bytes)`);
  fs.appendFileSync(resolved, content, encoding);

  const stats = fs.statSync(resolved);
  respond(true, { path: filePath, bytesAppended: contentBuffer.length }, null, {
    size: stats.size,
    mtime: stats.mtime.toISOString(),
  });
}

async function handleDeleteFile(params, workspaceRoot, agentId) {
  const { path: filePath } = params;
  if (!filePath) return respond(false, null, 'Missing required param: path');

  const { safe, resolved, error } = resolveSafePath(filePath, workspaceRoot);
  if (!safe) return respond(false, null, error);

  if (!fs.existsSync(resolved)) {
    return respond(false, null, `File not found: ${filePath}`);
  }

  log(agentId, 'DEBUG', `deleteFile: ${resolved}`);
  fs.unlinkSync(resolved);

  respond(true, { path: filePath, deleted: true }, null, {});
}

async function handleListDirectory(params, workspaceRoot, agentId) {
  const { path: dirPath = '.', recursive = false } = params;

  const { safe, resolved, error } = resolveSafePath(dirPath, workspaceRoot);
  if (!safe) return respond(false, null, error);

  if (!fs.existsSync(resolved)) {
    return respond(false, null, `Directory not found: ${dirPath}`);
  }

  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    return respond(false, null, `Not a directory: ${dirPath}`);
  }

  log(agentId, 'DEBUG', `listDirectory: ${resolved}`);

  const entries = fs.readdirSync(resolved, { withFileTypes: true });
  const items = entries.map((entry) => ({
    name: entry.name,
    type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
    path: path.join(dirPath, entry.name),
  }));

  respond(true, { path: dirPath, entries: items, count: items.length }, null, {});
}

async function handleStat(params, workspaceRoot, agentId) {
  const { path: filePath } = params;
  if (!filePath) return respond(false, null, 'Missing required param: path');

  const { safe, resolved, error } = resolveSafePath(filePath, workspaceRoot);
  if (!safe) return respond(false, null, error);

  if (!fs.existsSync(resolved)) {
    return respond(false, null, `Path not found: ${filePath}`);
  }

  log(agentId, 'DEBUG', `stat: ${resolved}`);
  const stats = fs.statSync(resolved);

  respond(true, {
    path: filePath,
    size: stats.size,
    isFile: stats.isFile(),
    isDirectory: stats.isDirectory(),
    mtime: stats.mtime.toISOString(),
    ctime: stats.ctime.toISOString(),
    atime: stats.atime.toISOString(),
    mode: stats.mode.toString(8),
  }, null, {});
}

// ─── Main ───────────────────────────────────────────────────────────────────

const ACTION_MAP = {
  readFile: handleReadFile,
  writeFile: handleWriteFile,
  appendFile: handleAppendFile,
  deleteFile: handleDeleteFile,
  listDirectory: handleListDirectory,
  listFiles: handleListDirectory,
  list: handleListDirectory,
  stat: handleStat,
};

let inputData = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', (chunk) => { inputData += chunk; });
process.stdin.on('end', () => {
  const startTime = Date.now();
  try {
    const input = JSON.parse(inputData.trim());
    const { action, params = {}, context = {} } = input;
    const agentId = context.agentId || '_unknown';
    const cwd = context.cwd || process.cwd();

    log(agentId, 'INFO', `Action: ${action} Params: ${JSON.stringify(params)}`);

    const handler = ACTION_MAP[action];
    if (!handler) {
      respond(false, null, `Unknown action: "${action}". Supported: ${Object.keys(ACTION_MAP).join(', ')}`, {
        durationMs: Date.now() - startTime,
      });
      return;
    }

    handler(params, cwd, agentId).catch((err) => {
      log(agentId, 'ERROR', `Action ${action} failed: ${err.message}`);
      respond(false, null, `Action failed: ${err.message}`, { durationMs: Date.now() - startTime });
    });
  } catch (err) {
    respond(false, null, `Failed to parse input: ${err.message}`, { durationMs: Date.now() - startTime });
  }
});

// Handle empty stdin timeout
setTimeout(() => {
  if (!inputData) {
    respond(false, null, 'No input received (stdin timeout)', {});
  }
}, 5000);
