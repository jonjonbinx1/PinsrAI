import * as fs from 'fs';
import * as path from 'path';
import matter from 'gray-matter';
import { localSkillsDir, userSkillsDir, ensureDir, agentsRoot } from '../core/pinsrPaths';
import { getSystemLogger } from '../core/logging';
import { SkillMetadata } from './skillTypes';
import { hashSkillFolder } from './skillHashing';
import { saveVerificationRecord } from '../core/verificationStore';

async function copyRecursive(src: string, dest: string): Promise<void> {
  const entries = fs.readdirSync(src, { withFileTypes: true });
  if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });

  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function readSkillMetadata(folder: string): SkillMetadata | null {
  const mdPath = path.join(folder, 'skill.md');
  if (!fs.existsSync(mdPath)) return null;
  const raw = fs.readFileSync(mdPath, 'utf-8');
  try {
    const parsed = matter(raw);
    const data = parsed.data as Record<string, any>;
    return {
      name: data.name || path.basename(folder),
      version: data.version || '0.0.0',
      description: data.description || '',
      requiresCode: data.requires_code === true,
      entrypoint: data.entrypoint,
      language: data.language,
      permissions: Array.isArray(data.permissions) ? data.permissions : [],
      llmModel: data.llm_model,
      tags: Array.isArray(data.tags) ? data.tags : [],
    };
  } catch {
    return null;
  }
}

/**
 * Install bundled skills from project's ./skills into user's ~/.pinsrAI/skills.
 * Options:
 *  - force: overwrite existing user skills
 *  - backup: create backups of existing user skills before overwrite
 *  - version: if provided, only install the given version for matching skills (if available in bundled set)
 */
export async function installBundledSkills(opts?: { force?: boolean; backup?: boolean; version?: string }): Promise<void> {
  const logger = getSystemLogger();
  const src = localSkillsDir();
  const dest = userSkillsDir();

  ensureDir(dest);

  if (!fs.existsSync(src)) {
    logger.debug(`No bundled skills found at ${src}`);
    return;
  }

  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const srcFolder = path.join(src, entry.name);
    const destFolder = path.join(dest, entry.name);

    const metadata = readSkillMetadata(srcFolder);
    if (opts?.version && metadata && metadata.version !== opts.version) {
      logger.debug(`Skipping bundled skill ${entry.name} v${metadata?.version}: version filter ${opts.version}`);
      continue;
    }

    if (fs.existsSync(destFolder)) {
      if (!opts?.force) {
        logger.debug(`User skill exists, skipping: ${entry.name}`);
        continue;
      }

      // Backup existing
      if (opts?.backup ?? true) {
        const backupBase = path.join(dest, '.backups', entry.name);
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupFolder = path.join(backupBase, timestamp);
        try {
          await copyRecursive(destFolder, backupFolder);
          logger.info(`Backed up existing skill ${entry.name} to ${backupFolder}`);
        } catch (err) {
          logger.error(`Failed to backup existing skill ${entry.name}: ${err}`);
        }
      }

      // Remove destination before copying
      try {
        fs.rmSync(destFolder, { recursive: true, force: true });
      } catch (err) {
        logger.warn(`Failed to remove destination ${destFolder} before install: ${err}`);
      }
    }

    try {
      await copyRecursive(srcFolder, destFolder);
      logger.info(`Installed bundled skill: ${entry.name}`);
      // Mark as trusted for existing agents so default-installed skills don't show as unverified
      try {
        const localHash = hashSkillFolder(destFolder);
        const record = {
          skillName: entry.name,
          localHash,
          remoteHash: null,
          status: 'trusted',
          lastChecked: new Date().toISOString(),
        } as any;

        // Mark for all agents present
        if (fs.existsSync(agentsRoot())) {
          const agentEntries = fs.readdirSync(agentsRoot(), { withFileTypes: true }).filter((d) => d.isDirectory());
          for (const a of agentEntries) {
            try {
              saveVerificationRecord(a.name, record);
            } catch (e) {
              logger.debug(`Failed to write verification record for agent ${a.name}: ${e}`);
            }
          }
        }
      } catch (e) {
        logger.debug(`Failed to compute/write verification record for ${entry.name}: ${e}`);
      }
    } catch (err) {
      logger.error(`Failed to install bundled skill ${entry.name}: ${err}`);
    }
  }
}

/**
 * Revert a user skill to a specific version.
 * Looks for backups first, then bundled project skills with matching version.
 */
export async function revertSkillToVersion(skillName: string, version: string): Promise<boolean> {
  const logger = getSystemLogger();
  const dest = userSkillsDir();
  const backupBase = path.join(dest, '.backups', skillName);

  // Search backups
  if (fs.existsSync(backupBase)) {
    const timestamps = fs.readdirSync(backupBase, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort().reverse();
    for (const ts of timestamps) {
      const candidate = path.join(backupBase, ts);
      const meta = readSkillMetadata(candidate);
      if (meta && meta.version === version) {
        // backup current
        const destFolder = path.join(dest, skillName);
        if (fs.existsSync(destFolder)) {
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
          const curBackup = path.join(backupBase, `pre-revert-${timestamp}`);
          try { await copyRecursive(destFolder, curBackup); logger.info(`Backed up current skill to ${curBackup}`); } catch {}
          try { fs.rmSync(destFolder, { recursive: true, force: true }); } catch {}
        }
        try { await copyRecursive(candidate, path.join(dest, skillName)); logger.info(`Reverted ${skillName} to version ${version} from backup ${ts}`); return true; } catch (err) { logger.error(`Failed to restore backup ${candidate}: ${err}`); }
      }
    }
  }

  // Fallback: look in bundled skills
  const srcBase = localSkillsDir();
  if (fs.existsSync(srcBase)) {
    const entries = fs.readdirSync(srcBase, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const folder = path.join(srcBase, entry.name);
      const meta = readSkillMetadata(folder);
      if (meta && meta.name === skillName && meta.version === version) {
        const destFolder = path.join(dest, skillName);
        if (fs.existsSync(destFolder)) {
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
          const curBackup = path.join(dest, '.backups', skillName, `pre-revert-${timestamp}`);
          try { await copyRecursive(destFolder, curBackup); logger.info(`Backed up current skill to ${curBackup}`); } catch {}
          try { fs.rmSync(destFolder, { recursive: true, force: true }); } catch {}
        }
        try { await copyRecursive(folder, destFolder); logger.info(`Reverted ${skillName} to bundled version ${version}`); return true; } catch (err) { logger.error(`Failed to copy bundled skill ${folder}: ${err}`); }
      }
    }
  }

  return false;
}

export default installBundledSkills;
