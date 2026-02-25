import { resolveActionName, normalizeActionName } from '../src/core/agentInstance';
import { SkillDefinition } from '../src/skills/skillTypes';

// dummy minimal skill definition for tests
function makeSkill(actions: string[]): SkillDefinition {
  return {
    metadata: {
      name: 'test-skill',
      contributor: 'test',
      version: '1.0.0',
      description: '',
      requiresCode: true,
      entrypoint: 'run.js',
      language: 'node',
      permissions: [],
      tags: [],
      actions: actions.map((n) => ({ name: n, purpose: '' } as any)),
    },
    prompt: '',
    folderPath: '',
    skillMdPath: '',
    valid: true,
    validationErrors: [],
  };
}

describe('action resolution logic', () => {
  test('normalizeActionName works as before', () => {
    expect(normalizeActionName('create_file')).toBe('createFile');
    expect(normalizeActionName('apply-patch')).toBe('applyPatch');
  });

  test('fuzzy mapping matches single candidate', async () => {
    const skill = makeSkill(['createFile', 'readRaw']);
    const resolved = await resolveActionName('create_file', skill, { agentId: 'x' } as any);
    expect(resolved).toBe('createFile');
  });

  test('fuzzy mapping handles close-but-not-exact matches', async () => {
    const skill = makeSkill(['doThing', 'doThings']);
    const resolved = await resolveActionName('do_things', skill, { agentId: 'x' } as any);
    expect(resolved).toBe('doThings'); // plural form matched
  });
});
