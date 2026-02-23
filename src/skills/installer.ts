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
      contributor: data.contributor || '',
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

  // Migrate any flat/top-level skill folders into contributor subfolders
  function migrateFlatUserSkills(): void {
    if (!fs.existsSync(dest)) return;
    const entries = fs.readdirSync(dest, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const e of entries) {
      // skip backups and hidden folders
      if (e.name.startsWith('.')) continue;
      const candidate = path.join(dest, e.name);
      const md = path.join(candidate, 'skill.md');
      if (!fs.existsSync(md)) continue;
      const meta = readSkillMetadata(candidate);
      if (!meta || !meta.contributor) continue;
      const target = path.join(dest, meta.contributor, meta.name);
      if (path.resolve(candidate) === path.resolve(target)) continue;
      // If target exists, back it up first
      if (fs.existsSync(target)) {
        const backupBase = path.join(dest, '.backups', meta.contributor, meta.name);
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupFolder = path.join(backupBase, timestamp);
        try {
          copyRecursive(target, backupFolder);
          logger.info(`Backed up existing target ${target} to ${backupFolder} before migration`);
        } catch (err) {
          logger.warn(`Failed to backup existing target ${target}: ${err}`);
        }
        try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
      }
      try {
        // Ensure target parent exists
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(candidate, target);
        logger.info(`Migrated flat skill ${e.name} -> ${meta.contributor}/${meta.name}`);
      } catch (err) {
        try {
          // fallback to copy then remove
          copyRecursive(candidate, target);
          fs.rmSync(candidate, { recursive: true, force: true });
          logger.info(`Migrated (copied) flat skill ${e.name} -> ${meta.contributor}/${meta.name}`);
        } catch (err2) {
          logger.error(`Failed to migrate flat skill ${candidate} -> ${target}: ${err2}`);
        }
      }
    }
  }

  // Run migration to ensure contributor-qualified layout
  try { migrateFlatUserSkills(); } catch (e) { logger.debug(`Migration of flat skills failed: ${e}`); }

  // Collect all skill folders under the bundled skills directory (support contributor/skill layout)
  function collectSkillFolders(root: string, baseRel = ''): Array<{ relative: string; folderPath: string }> {
    const results: Array<{ relative: string; folderPath: string }> = [];
    if (!fs.existsSync(root)) return results;
    const entries = fs.readdirSync(root, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const rel = baseRel ? `${baseRel}/${e.name}` : e.name;
      const full = path.join(root, e.name);
      const md = path.join(full, 'skill.md');
      if (fs.existsSync(md)) {
        results.push({ relative: rel.replace(/\\/g, '/'), folderPath: full });
      } else {
        results.push(...collectSkillFolders(full, rel));
      }
    }
    return results;
  }

  const found = collectSkillFolders(src);
  for (const f of found) {
    const srcFolder = f.folderPath;
    const metadata = readSkillMetadata(srcFolder);
    if (!metadata) {
      logger.debug(`Skipping bundled skill at ${srcFolder}: metadata unreadable`);
      continue;
    }
    if (!metadata.contributor || metadata.contributor.trim() === '') {
      logger.warn(`Skipping bundled skill ${metadata.name} at ${srcFolder}: missing contributor`);
      continue;
    }
    if (opts?.version && metadata.version !== opts.version) {
      logger.debug(`Skipping bundled skill ${metadata.name} v${metadata.version}: version filter ${opts.version}`);
      continue;
    }

    const destFolder = path.join(dest, metadata.contributor, metadata.name);

    // If destination exists and not forcing, skip
    if (fs.existsSync(destFolder)) {
      if (!opts?.force) {
        logger.debug(`User skill exists, skipping: ${metadata.contributor}/${metadata.name}`);
        continue;
      }

      // Backup existing
      if (opts?.backup ?? true) {
        const backupBase = path.join(dest, '.backups', metadata.contributor, metadata.name);
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupFolder = path.join(backupBase, timestamp);
        try {
          await copyRecursive(destFolder, backupFolder);
          logger.info(`Backed up existing skill ${metadata.contributor}/${metadata.name} to ${backupFolder}`);
        } catch (err) {
          logger.error(`Failed to backup existing skill ${metadata.contributor}/${metadata.name}: ${err}`);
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
      logger.info(`Installed bundled skill: ${metadata.contributor}/${metadata.name}`);
      // Mark as trusted for existing agents so default-installed skills don't show as unverified
        try {
          const localHash = hashSkillFolder(destFolder);
          const record = {
            skillName: `${metadata.contributor}/${metadata.name}`,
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
        logger.debug(`Failed to compute/write verification record for ${metadata.contributor}/${metadata.name}: ${e}`);
      }
    } catch (err) {
      logger.error(`Failed to install bundled skill ${metadata.contributor}/${metadata.name}: ${err}`);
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
  // Search backups recursively under dest/.backups for a matching skill metadata
  const backupsRoot = path.join(dest, '.backups');
  if (fs.existsSync(backupsRoot)) {
    const stack: string[] = [backupsRoot];
    while (stack.length) {
      const node = stack.pop()!;
      const entries = fs.readdirSync(node, { withFileTypes: true });
      for (const e of entries) {
        const p = path.join(node, e.name);
        if (e.isDirectory()) {
          // If directory looks like a timestamp folder that may contain a skill
          const meta = readSkillMetadata(p);
          if (meta && meta.name === skillName && meta.version === version) {
            // backup current
            const destFolder = path.join(dest, meta.contributor, skillName);
            if (fs.existsSync(destFolder)) {
              const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
              const curBackup = path.join(backupsRoot, meta.contributor, skillName, `pre-revert-${timestamp}`);
              try { await copyRecursive(destFolder, curBackup); logger.info(`Backed up current skill to ${curBackup}`); } catch {}
              try { fs.rmSync(destFolder, { recursive: true, force: true }); } catch {}
            }
            try { await copyRecursive(p, path.join(dest, meta.contributor, skillName)); logger.info(`Reverted ${meta.contributor}/${skillName} to version ${version} from backup`); return true; } catch (err) { logger.error(`Failed to restore backup ${p}: ${err}`); }
          }
          stack.push(p);
        }
      }
    }
  }

  // Fallback: look in bundled skills (support nested contributor/skill layout)
  const srcBase = localSkillsDir();
  function collectSkillFolders(root: string, baseRel = ''): Array<{ relative: string; folderPath: string }> {
    const results: Array<{ relative: string; folderPath: string }> = [];
    if (!fs.existsSync(root)) return results;
    const entries = fs.readdirSync(root, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const rel = baseRel ? `${baseRel}/${e.name}` : e.name;
      const full = path.join(root, e.name);
      const md = path.join(full, 'skill.md');
      if (fs.existsSync(md)) {
        results.push({ relative: rel.replace(/\\/g, '/'), folderPath: full });
      } else {
        results.push(...collectSkillFolders(full, rel));
      }
    }
    return results;
  }

  if (fs.existsSync(srcBase)) {
    const found = collectSkillFolders(srcBase);
    for (const f of found) {
      const folder = f.folderPath;
      const meta = readSkillMetadata(folder);
      if (meta && meta.name === skillName && meta.version === version) {
        const destFolder = path.join(dest, meta.contributor, skillName);
        if (fs.existsSync(destFolder)) {
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
          const curBackup = path.join(dest, '.backups', meta.contributor, skillName, `pre-revert-${timestamp}`);
          try { await copyRecursive(destFolder, curBackup); logger.info(`Backed up current skill to ${curBackup}`); } catch {}
          try { fs.rmSync(destFolder, { recursive: true, force: true }); } catch {}
        }
        try { await copyRecursive(folder, destFolder); logger.info(`Reverted ${meta.contributor}/${skillName} to bundled version ${version}`); return true; } catch (err) { logger.error(`Failed to copy bundled skill ${folder}: ${err}`); }
      }
    }
  }

  return false;
}

export default installBundledSkills;
