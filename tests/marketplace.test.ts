import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as marketplace from '../src/skills/marketplace';
import * as verifier from '../src/skills/skillVerifier';
import { discoverSkills } from '../src/skills/skillLoader';
import { verifyAllSkills } from '../src/skills/skillVerifier';
import * as pinsrPaths from '../src/core/pinsrPaths';

function tmpDir(): string {
  const dir = path.join(os.tmpdir(), `pinsrai-mp-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanup(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

describe('marketplace utilities', () => {
  it('scanSkillsDirectory should find nested contributor/skill folders', () => {
    const base = tmpDir();
    const contrib = path.join(base, 'alice');
    const skill = path.join(contrib, 'hello');
    fs.mkdirSync(skill, { recursive: true });
    const md = `---\nname: hello\ndescription: test\n---\nThis is a skill.`;
    fs.writeFileSync(path.join(skill, 'skill.md'), md, 'utf-8');

    const results = marketplace.scanSkillsDirectory(base);
    expect(results.length).toBe(1);
    expect(results[0].contributor).toBe('alice');
    expect(results[0].folderName).toBe('hello');
    expect(results[0].relativePath).toBe('alice/hello');
    expect(results[0].metadata.name).toBe('hello');

    cleanup(base);
  });

  it('installRemoteSkill should copy skill to local directory and detect conflicts', async () => {
    const remote = tmpDir();
    const contrib = path.join(remote, 'bob');
    const skill = path.join(contrib, 'world');
    fs.mkdirSync(skill, { recursive: true });
    const md = `---\nname: world\nversion: "1.0.0"\n---\nSkill body`;
    fs.writeFileSync(path.join(skill, 'skill.md'), md, 'utf-8');

    // stub remote repo sync to return our fake remote path
    vi.spyOn(verifier, 'syncRemoteSkillsRepo').mockResolvedValue(remote as any);

    const local = tmpDir();
    // stub localSkillsDir to our temp
    vi.spyOn(pinsrPaths, 'localSkillsDir').mockReturnValue(local);

    const res1 = await marketplace.installRemoteSkill('bob/world');
    expect(res1.success).toBe(true);
    const installedPath = path.join(local, 'bob', 'world');
    expect(fs.existsSync(installedPath)).toBe(true);
    expect(fs.readFileSync(path.join(installedPath, 'skill.md'), 'utf-8')).toContain('world');

    // installing again without force should report already installed
    const res2 = await marketplace.installRemoteSkill('bob/world');
    expect(res2.success).toBe(true);
    expect(res2.message).toMatch(/already installed/i);

    // simulate version conflict
    const md2 = `---\nname: world\nversion: "2.0.0"\n---\n`; // change version
    fs.writeFileSync(path.join(remote, 'bob', 'world', 'skill.md'), md2, 'utf-8');
    const res3 = await marketplace.installRemoteSkill('bob/world');
    expect(res3.success).toBe(false);
    // message should indicate a version conflict/exists condition
    expect(res3.error).toMatch(/already exists|overwrite/i);

    // force overwrite should succeed
    const res4 = await marketplace.installRemoteSkill('bob/world', { force: true });
    expect(res4.success).toBe(true);

    cleanup(remote);
    cleanup(local);
  });

  it('skillLoader should discover nested skills', () => {
    const base = tmpDir();
    const contrib = path.join(base, 'carol');
    const skill = path.join(contrib, 'nested');
    fs.mkdirSync(skill, { recursive: true });
    const md = `---\nname: nested\nversion: "0.1.0"\n---\nHello`;
    fs.writeFileSync(path.join(skill, 'skill.md'), md, 'utf-8');

    // stub localSkillsDir to our temp
    vi.spyOn(pinsrPaths, 'localSkillsDir').mockReturnValue(base);
    const found = discoverSkills();
    expect(found.length).toBeGreaterThanOrEqual(1);
    expect(found.some((s: any) => s.metadata.name === 'nested')).toBe(true);

    cleanup(base);
  });

  it('verifyAllSkills should return records keyed by relative path', () => {
    const base = tmpDir();
    const contrib = path.join(base, 'dave');
    const skill = path.join(contrib, 'check');
    fs.mkdirSync(skill, { recursive: true });
    const md = `---\nname: check\nversion: "0.0.1"\n---\n`; 
    fs.writeFileSync(path.join(skill, 'skill.md'), md, 'utf-8');

    vi.spyOn(pinsrPaths, 'localSkillsDir').mockReturnValue(base);
    const results = verifyAllSkills();
    expect(results.has('dave/check')).toBe(true);
    const rec = results.get('dave/check');
    expect(rec?.skillName).toBe('dave/check');

    cleanup(base);
  });
});
