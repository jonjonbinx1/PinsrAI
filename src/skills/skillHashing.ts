/**
 * skillHashing.ts — Compute deterministic hashes for skill folders.
 * Used for comparing local skills against remote verified versions.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

/**
 * Compute a SHA-256 hash of all files in a skill folder.
 * Files are sorted by relative path for determinism.
 */
export function hashSkillFolder(folderPath: string): string {
  const hash = crypto.createHash('sha256');
  const files = getAllFiles(folderPath).sort();

  for (const filePath of files) {
    const relativePath = path.relative(folderPath, filePath).replace(/\\/g, '/');
    const content = fs.readFileSync(filePath);
    // Include the relative path in the hash to detect renames
    hash.update(relativePath);
    hash.update(content);
  }

  return hash.digest('hex');
}

/**
 * Recursively get all files in a directory.
 */
function getAllFiles(dirPath: string, files: string[] = []): string[] {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      // Skip hidden dirs and node_modules
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      getAllFiles(fullPath, files);
    } else {
      // Skip hidden files
      if (!entry.name.startsWith('.')) {
        files.push(fullPath);
      }
    }
  }
  return files;
}

/**
 * Compute hash for a single file.
 */
export function hashFile(filePath: string): string {
  const content = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(content).digest('hex');
}
