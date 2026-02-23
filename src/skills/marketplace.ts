import * as fs from 'fs';
import * as path from 'path';
import matter from 'gray-matter';
import { syncRemoteSkillsRepo } from './skillVerifier';
import { localSkillsDir, userSkillsDir } from '../core/pinsrPaths';
import { getSystemLogger } from '../core/logging';

export interface MarketplaceSkill {
  /** Contributor folder name from remote repo */
  contributor: string;
  /** Skill folder name (unnested) */
  folderName: string;
  /** Relative path under the repo, e.g. "alice/weather" */
  relativePath: string;
  /** Raw metadata parsed from frontmatter */
  metadata: Record<string, any>;
  /** Markdown body (description) after frontmatter */
  readme: string;
}

/**
 * Recursively scan a directory looking for subfolders that contain a skill.md file.
 * Returns an array of objects describing the path relative to the supplied root.
 */
export function scanSkillsDirectory(baseDir: string): MarketplaceSkill[] {
  const results: MarketplaceSkill[] = [];

  function recurse(current: string, rel: string) {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const newRel = rel ? `${rel}/${entry.name}` : entry.name;
      const fullPath = path.join(current, entry.name);
      const skillMd = path.join(fullPath, 'skill.md');
      if (fs.existsSync(skillMd)) {
        try {
          const raw = fs.readFileSync(skillMd, 'utf-8');
          const parsed = matter(raw);
          const metadata = parsed.data as Record<string, any>;
          const readme = parsed.content.trim();
          const [contributor, folder] = newRel.split('/');
          results.push({
            contributor: contributor || '',
            folderName: folder || entry.name,
            relativePath: newRel.replace(/\\/g, '/'),
            metadata,
            readme,
          });
        } catch (err) {
          // ignore parse errors
        }
      } else {
        recurse(fullPath, newRel);
      }
    }
  }

  if (fs.existsSync(baseDir)) {
    recurse(baseDir, '');
  }

  return results;
}

/**
 * List all skills available in the remote repository (pulling down the latest copy first).
 */
export async function listRemoteSkills(): Promise<MarketplaceSkill[]> {
  const logger = getSystemLogger();
  try {
    const cacheDir = await syncRemoteSkillsRepo();
    const pinsrDir = path.join(cacheDir, 'pinsr');
    if (fs.existsSync(pinsrDir)) {
      return scanSkillsDirectory(pinsrDir);
    }
    // fallback to scanning repo root if expected subfolder not present
    return scanSkillsDirectory(cacheDir);
  } catch (err) {
    logger.warn(`Failed to list remote skills: ${err}`);
    return [];
  }
}

/**
 * Install a remote skill (identified by relative path) into the local project skills directory.
 * If the skill already exists locally, a conflict error is returned unless `force` is true.
 */
export async function installRemoteSkill(
  relativePath: string,
  opts?: { force?: boolean }
): Promise<{ success: boolean; error?: string; message?: string }> {
  const logger = getSystemLogger();
  try {
    const cacheDir = await syncRemoteSkillsRepo();
    // Prefer the 'pinsr' subfolder inside the remote repo (some repos organize skills there)
    const remotePinsr = path.join(cacheDir, 'pinsr');
    let remoteFolder = path.join(remotePinsr, relativePath);
    if (!fs.existsSync(remoteFolder)) {
      // fallback to repo root layout
      remoteFolder = path.join(cacheDir, relativePath);
    }

    if (!fs.existsSync(remoteFolder)) {
      return { success: false, error: 'Skill not found in remote repository' };
    }

    const skillMdPath = path.join(remoteFolder, 'skill.md');
    if (!fs.existsSync(skillMdPath)) {
      return { success: false, error: 'skill.md missing for selected skill' };
    }

    // parse metadata to ensure at least a name field exists
    let metadata: Record<string, any>;
    try {
      const parsed = matter(fs.readFileSync(skillMdPath, 'utf-8'));
      metadata = parsed.data as Record<string, any>;
    } catch (err) {
      return { success: false, error: 'Failed to parse skill.md' };
    }

    if (!metadata.name) {
      return { success: false, error: 'skill.md does not contain a name field' };
    }

    // Determine contributor: prefer explicit frontmatter, else derive from relativePath first segment
    const contributor = (metadata.contributor && String(metadata.contributor).trim()) || relativePath.split('/')[0] || '';
    if (!contributor) {
      return { success: false, error: 'Unable to determine contributor for this skill' };
    }

    const destBase = userSkillsDir();
    const destFolder = path.join(destBase, contributor, metadata.name);

    // check for existing installation
    if (fs.existsSync(destFolder)) {
      if (!opts?.force) {
        // read local version to report conflict
        try {
          const existingData = matter(fs.readFileSync(path.join(destFolder, 'skill.md'), 'utf-8'))
            .data as Record<string, any>;
          const versionLocal = existingData.version || '0.0.0';
          const versionRemote = metadata.version || '0.0.0';
          if (versionLocal === versionRemote) {
            return { success: true, message: 'Skill already installed at matching version' };
          }
          return {
            success: false,
            error: `Skill already exists (local v${versionLocal}, remote v${versionRemote}); use force option to overwrite`,
          };
        } catch {
          return { success: false, error: 'Skill already exists locally' };
        }
      }
      // if force, remove existing folder
      try {
        fs.rmSync(destFolder, { recursive: true, force: true });
      } catch (e) {
        logger.warn(`Failed to remove existing local skill folder: ${e}`);
      }
    }

    // ensure parent dirs
    fs.mkdirSync(path.dirname(destFolder), { recursive: true });

    // copy contents
    copyRecursive(remoteFolder, destFolder);

    // mark installed path in logs
    logger.info(`Installed remote skill to ${destFolder}`);

    return { success: true, message: 'Installed successfully' };
  } catch (err: any) {
    logger.error(`Installation failed for ${relativePath}: ${err}`);
    return { success: false, error: err.message || String(err) };
  }
}

/**
 * Simple recursive directory copy helper (sync). Similar to installer.copyRecursive.
 */
function copyRecursive(src: string, dest: string): void {
  const entries = fs.readdirSync(src, { withFileTypes: true });
  fs.mkdirSync(dest, { recursive: true });

  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}
