/**
 * skillVerifier.ts — Git-based skill verification.
 * Clones/fetches the remote skills repo and compares hashes.
 */

import * as fs from 'fs';
import * as path from 'path';
import simpleGit, { SimpleGit } from 'simple-git';
import { skillsRemoteCacheDir, ensureDir, localSkillsDir, userSkillsDir } from '../core/pinsrPaths';
import matter from 'gray-matter';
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
  // skillName may be a path like "contributor/skill". Use it directly when constructing
  // the remote path so that nested structure is supported.
  const cacheDir = skillsRemoteCacheDir();
  const REMOTE_SUBPATH = 'pinsr';
  let remoteFolder = path.join(cacheDir, REMOTE_SUBPATH, skillName);
  if (!fs.existsSync(remoteFolder)) {
    // fallback to repo root layout
    remoteFolder = path.join(cacheDir, skillName);
  }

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

// Helper: recursively find skill folders beneath `dir` and return their paths
function collectSkillFolders(dir: string, baseRel = ''): Array<{ relative: string; folderPath: string }> {
  const results: Array<{ relative: string; folderPath: string }> = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    const fullPath = path.join(dir, entry.name);
    const skillMd = path.join(fullPath, 'skill.md');
    if (fs.existsSync(skillMd)) {
      results.push({ relative: rel.replace(/\\/g, '/'), folderPath: fullPath });
    } else {
      // dive deeper in case of contributor/skill structure
      results.push(...collectSkillFolders(fullPath, rel));
    }
  }
  return results;
}

export function verifyAllSkills(skillsDir?: string): Map<string, VerificationRecord> {
  const dir = skillsDir || userSkillsDir();
  const results = new Map<string, VerificationRecord>();

  const skillFolders = collectSkillFolders(dir);
  for (const { relative, folderPath } of skillFolders) {
    const record = verifySkill(relative, folderPath);
    results.set(relative, record);
  }

  return results;
}


/**
 * Pull updated skills from remote into the local /skills/ directory.
 * Only updates skills that already exist locally.
 */
export async function pullSkillUpdates(skillsDir?: string): Promise<string[]> {
  const logger = getSystemLogger();
  // By default, update the user's skills directory (~/.pinsrAI/skills), not the project ./skills
  const dir = skillsDir || userSkillsDir();
  const cacheDir = skillsRemoteCacheDir();
  const updated: string[] = [];

  const REMOTE_SUBPATH = 'pinsr';
  const remoteRoot = path.join(cacheDir, REMOTE_SUBPATH);
  if (!fs.existsSync(cacheDir) && !fs.existsSync(remoteRoot)) {
    logger.warn('Remote skills cache not found. Run sync first.');
    return updated;
  }

  // Ensure user skills dir exists so we can copy remote skills into it
  if (!fs.existsSync(dir)) {
    try {
      ensureDir(dir);
    } catch (e) {
      logger.warn(`Failed to create user skills dir ${dir}: ${e}`);
      return updated;
    }
  }

  // Build lists of skills with relative paths for both local and remote
  const localSkills = collectSkillFolders(dir);
  const remoteBase = fs.existsSync(remoteRoot) ? remoteRoot : cacheDir;
  const remoteSkills = collectSkillFolders(remoteBase);

  // Index local skills by skill name (from skill.md) to handle path differences
  const localByName: Record<string, { relative: string; folderPath: string }> = {};
  for (const l of localSkills) {
    try {
      const md = path.join(l.folderPath, 'skill.md');
      if (fs.existsSync(md)) {
        const data = matter(fs.readFileSync(md, 'utf-8')).data || {};
        const name = data.name || l.relative.replace(/\\/g, '/');
        const contributor = data.contributor || '';
        const key = contributor ? `${contributor}/${name}` : name;
        localByName[key] = l;
      }
    } catch (e) {
      logger.debug(`Failed to read local skill metadata for ${l.relative}: ${e}`);
    }
  }

  // compare each remote skill to corresponding local folder
  for (const { relative, folderPath: remoteFolder } of remoteSkills) {
    // read remote skill name (if present)
    let remoteName: string | undefined;
    let remoteContributor: string | undefined;
    let remoteSkillName: string | undefined;
    try {
      const md = path.join(remoteFolder, 'skill.md');
      if (fs.existsSync(md)) {
        const data = matter(fs.readFileSync(md, 'utf-8')).data || {};
        const rname = data.name;
        const rcontrib = data.contributor || '';
        remoteContributor = rcontrib || undefined;
        remoteSkillName = rname || undefined;
        remoteName = rcontrib ? `${rcontrib}/${rname}` : rname;
      }
    } catch (e) {
      logger.debug(`Failed to read remote skill metadata for ${relative}: ${e}`);
    }

    // Prefer matching by contributor/name; fallback to relative path
    const localEntry = remoteName ? localByName[remoteName] : localSkills.find((l) => l.relative === relative);
    // Determine destination folder: prefer existing localEntry, else place under contributor/name when contributor present
    let destFolder: string;
    if (localEntry) {
      destFolder = localEntry.folderPath;
    } else if (remoteContributor && remoteSkillName) {
      destFolder = path.join(dir, remoteContributor, remoteSkillName);
    } else {
      destFolder = path.join(dir, relative);
    }
    if (localEntry) {
      let shouldUpdate = false;
      try {
        const localHash = hashSkillFolder(localEntry.folderPath);
        const remoteHash = hashSkillFolder(remoteFolder);
        if (localHash !== remoteHash) {
          shouldUpdate = true;
        } else {
          // Hashes match — still consider a version bump in frontmatter an update
          try {
            const localMd = path.join(localEntry.folderPath, 'skill.md');
            const remoteMd = path.join(remoteFolder, 'skill.md');
            if (fs.existsSync(localMd) && fs.existsSync(remoteMd)) {
              const localRaw = fs.readFileSync(localMd, 'utf-8');
              const remoteRaw = fs.readFileSync(remoteMd, 'utf-8');
              const localVer = (matter(localRaw).data || {}).version || '';
              const remoteVer = (matter(remoteRaw).data || {}).version || '';
              if (localVer !== remoteVer) {
                shouldUpdate = true;
              }
            }
          } catch (e) {
            logger.debug(`Version compare failed for ${relative}: ${e}`);
          }
        }
      } catch (e) {
        logger.debug(`Hash compare failed for ${relative}: ${e}`);
        shouldUpdate = true;
      }

      if (shouldUpdate) {
        logger.info(`Updating skill: ${remoteName ?? relative}`);
        try {
          fs.rmSync(destFolder, { recursive: true, force: true });
        } catch (e) {
          logger.debug(`Failed to remove existing folder ${destFolder}: ${e}`);
        }
        copyDirSync(remoteFolder, destFolder);
        updated.push(remoteName ?? relative);
      }
    } else {
      // skill exists remotely but not locally
      const addName = remoteName ?? relative;
      logger.info(`Adding new skill from remote: ${addName}`);
      fs.mkdirSync(path.dirname(destFolder), { recursive: true });
      copyDirSync(remoteFolder, destFolder);
      updated.push(addName);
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
