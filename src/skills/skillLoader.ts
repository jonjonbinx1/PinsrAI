/**
 * skillLoader.ts — Discovers and loads skills from the /skills/ directory.
 * Parses YAML frontmatter and validates skill definitions.
 */

import * as fs from 'fs';
import * as path from 'path';
import matter from 'gray-matter';
import { localSkillsDir, userSkillsDir, agentSkillsDir } from '../core/pinsrPaths';
import { SkillMetadata, SkillDefinition } from './skillTypes';
import { parseUiSchema, SkillUiSchema } from './skillUiSchema';
import { getSystemLogger } from '../core/logging';

/**
 * Parse a skill.md file into a SkillDefinition.
 */
export function parseSkillMd(skillMdPath: string, folderPath: string): SkillDefinition {
  const errors: string[] = [];
  const raw = fs.readFileSync(skillMdPath, 'utf-8');

  let parsed: matter.GrayMatterFile<string>;
  try {
    parsed = matter(raw);
  } catch (err) {
    return {
      metadata: emptyMetadata(path.basename(folderPath)),
      prompt: '',
      folderPath,
      skillMdPath,
      valid: false,
      validationErrors: [`Failed to parse frontmatter: ${err}`],
    };
  }

  const data = parsed.data as Record<string, any>;

  // Build metadata with defaults
  const metadata: SkillMetadata = {
    name: data.name || path.basename(folderPath),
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

  // Validate required fields
  if (!metadata.name) {
    errors.push('Missing required field: name');
  }
  if (!metadata.contributor) {
    errors.push('Missing required field: contributor');
  }

  // If requires_code, ensure entrypoint exists
  if (metadata.requiresCode) {
    if (!metadata.entrypoint) {
      errors.push('requires_code is true but no entrypoint specified');
    } else {
      const entrypointPath = path.join(folderPath, metadata.entrypoint);
      if (!fs.existsSync(entrypointPath)) {
        errors.push(`Entrypoint file not found: ${metadata.entrypoint}`);
      }
    }
  }

  // Parse optional declarative UI schema
  let uiSchema: SkillUiSchema | undefined;
  if (data.ui !== undefined) {
    const { schema, errors: uiErrors } = parseUiSchema(data.ui);
    uiSchema = schema;
    for (const uiErr of uiErrors) {
      errors.push(`UI schema: ${uiErr}`);
    }
  }

  return {
    metadata,
    prompt: parsed.content.trim(),
    folderPath,
    skillMdPath,
    valid: errors.length === 0,
    validationErrors: errors,
    uiSchema,
  };
}

/**
 * Discover and load all skills from the /skills/ directory.
 */
export function discoverSkills(agentId?: string): SkillDefinition[] {
  const logger = getSystemLogger();

  // Search order (precedence): agent-specific -> user (~/.pinsrAI/skills) -> project ./skills
  const dirs: string[] = [];
  if (agentId) dirs.push(agentSkillsDir(agentId));
  dirs.push(userSkillsDir());
  dirs.push(localSkillsDir());

  const skillsMap = new Map<string, SkillDefinition>();

  // helper to recursively collect folders containing a skill.md
  function collectSkillFolders(root: string): string[] {
    const results: string[] = [];
    if (!fs.existsSync(root)) return results;
    const entries = fs.readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(root, entry.name);
      const skillMdPath = path.join(fullPath, 'skill.md');
      if (fs.existsSync(skillMdPath)) {
        results.push(fullPath);
      } else {
        results.push(...collectSkillFolders(fullPath));
      }
    }
    return results;
  }

  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) {
      logger.debug(`Skipping skills dir (not exists): ${dir}`);
      continue;
    }

    const skillFolders = collectSkillFolders(dir);
    for (const folderPath of skillFolders) {
      const skillMdPath = path.join(folderPath, 'skill.md');
      try {
        const skill = parseSkillMd(skillMdPath, folderPath);
        const name = skill.metadata.name;
        // Skip invalid skills or those missing contributor (enforce contributor tagging)
        if (!skill.valid) {
          logger.warn(`Skipping invalid skill ${name} from ${dir}: ${skill.validationErrors.join('; ')}`);
          continue;
        }

        if (!skill.metadata.contributor || skill.metadata.contributor.trim() === '') {
          logger.warn(`Skipping skill ${name} from ${dir}: missing contributor frontmatter`);
          continue;
        }

        const key = `${skill.metadata.contributor}/${skill.metadata.name}`;
        if (skillsMap.has(key)) {
          logger.info(`Skipping skill ${key} from ${dir}: higher-precedence copy already loaded`);
          continue;
        }

        logger.info(`Loaded skill: ${key} v${skill.metadata.version} (from ${dir})`);
        skillsMap.set(key, skill);
      } catch (err) {
        logger.error(`Failed to load skill from ${folderPath}: ${err}`);
      }
    }
  }

  return Array.from(skillsMap.values());
}

function emptyMetadata(name: string): SkillMetadata {
  return {
    name,
    contributor: '',
    version: '0.0.0',
    description: '',
    requiresCode: false,
    permissions: [],
    tags: [],
  };
}
