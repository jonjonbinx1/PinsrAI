/**
 * skillVerifier.ts — Git-based skill verification.
 * Clones/fetches the remote skills repo and compares hashes.
 */

import * as fs from 'fs';
import * as path from 'path';
import simpleGit, { SimpleGit } from 'simple-git';
import { skillsRemoteCacheDir, ensureDir, localSkillsDir } from '../core/pinsrPaths';
import { loadGlobalConfig } from '../core/config';
import { hashSkillFolder } from './skillHashing';
import { VerificationRecord, VerificationStatus } from './skillTypes';
import { getSystemLogger } from '../core/logging';

/**
 * Ensure the remote skills repo is cloned/updated locally.
 */
export async function syncRemoteSkillsRepo(): Promise<string> {
  const logger = getSystemLogger();
  const config = loadGlobalConfig();
  const cacheDir = skillsRemoteCacheDir();
  const repoUrl = config.verification.remoteRepo;

  ensureDir(path.dirname(cacheDir));

  const git: SimpleGit = simpleGit();

  if (fs.existsSync(path.join(cacheDir, '.git'))) {
    // Already cloned — fetch latest
    logger.info('Fetching latest from remote skills repo...');
    const repoGit = simpleGit(cacheDir);
    try {
      await repoGit.fetch('origin', 'main');
      await repoGit.reset(['--hard', 'origin/main']);
      logger.info('Remote skills repo updated.');
    } catch (err) {
      logger.warn(`Failed to update remote skills repo: ${err}`);
    }
  } else {
    // Clone fresh
    logger.info(`Cloning remote skills repo from ${repoUrl}...`);
    try {
      await git.clone(repoUrl, cacheDir, ['--depth', '1']);
      logger.info('Remote skills repo cloned.');
    } catch (err) {
      logger.error(`Failed to clone remote skills repo: ${err}`);
      throw err;
    }
  }

  return cacheDir;
}

/**
 * Verify a single skill by comparing local and remote hashes.
 */
export function verifySkill(skillName: string, localFolder: string): VerificationRecord {
  const cacheDir = skillsRemoteCacheDir();
  const remoteFolder = path.join(cacheDir, skillName);

  const localHash = hashSkillFolder(localFolder);

  let remoteHash: string | null = null;
  let status: VerificationStatus = 'unverified';

  if (fs.existsSync(remoteFolder)) {
    remoteHash = hashSkillFolder(remoteFolder);
    if (localHash === remoteHash) {
      status = 'verified';
    } else {
      status = 'unverified';
    }
  } else {
    // Remote skill not found — unverified
    status = 'unverified';
  }

  return {
    skillName,
    localHash,
    remoteHash,
    status,
    lastChecked: new Date().toISOString(),
  };
}

/**
 * Verify all local skills against the remote repo.
 */
export function verifyAllSkills(skillsDir?: string): Map<string, VerificationRecord> {
  const dir = skillsDir || localSkillsDir();
  const results = new Map<string, VerificationRecord>();

  if (!fs.existsSync(dir)) return results;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const folderPath = path.join(dir, entry.name);
    const skillMdPath = path.join(folderPath, 'skill.md');
    if (!fs.existsSync(skillMdPath)) continue;

    const record = verifySkill(entry.name, folderPath);
    results.set(entry.name, record);
  }

  return results;
}

/**
 * Pull updated skills from remote into the local /skills/ directory.
 * Only updates skills that already exist locally.
 */
export async function pullSkillUpdates(skillsDir?: string): Promise<string[]> {
  const logger = getSystemLogger();
  const dir = skillsDir || localSkillsDir();
  const cacheDir = skillsRemoteCacheDir();
  const updated: string[] = [];

  if (!fs.existsSync(cacheDir)) {
    logger.warn('Remote skills cache not found. Run sync first.');
    return updated;
  }

  if (!fs.existsSync(dir)) return updated;

  const localEntries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of localEntries) {
    if (!entry.isDirectory()) continue;

    const localFolder = path.join(dir, entry.name);
    const remoteFolder = path.join(cacheDir, entry.name);

    if (!fs.existsSync(remoteFolder)) continue;

    const localHash = hashSkillFolder(localFolder);
    const remoteHash = hashSkillFolder(remoteFolder);

    if (localHash !== remoteHash) {
      logger.info(`Updating skill: ${entry.name}`);
      // Remove local and copy remote
      fs.rmSync(localFolder, { recursive: true, force: true });
      copyDirSync(remoteFolder, localFolder);
      updated.push(entry.name);
    }
  }

  // Also copy new skills from remote that don't exist locally
  if (fs.existsSync(cacheDir)) {
    const remoteEntries = fs.readdirSync(cacheDir, { withFileTypes: true });
    for (const entry of remoteEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const localFolder = path.join(dir, entry.name);
      const remoteSkillMd = path.join(cacheDir, entry.name, 'skill.md');
      if (!fs.existsSync(localFolder) && fs.existsSync(remoteSkillMd)) {
        logger.info(`Adding new skill from remote: ${entry.name}`);
        copyDirSync(path.join(cacheDir, entry.name), localFolder);
        updated.push(entry.name);
      }
    }
  }

  return updated;
}

function copyDirSync(src: string, dest: string): void {
  ensureDir(dest);
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      if (!entry.name.startsWith('.')) {
        copyDirSync(srcPath, destPath);
      }
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}
