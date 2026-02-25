import { normalizeActionName, classifySkillError } from '../src/core/agentInstance';

describe('skill invocation helpers', () => {
  test('normalizeActionName converts snake_case to camelCase', () => {
    expect(normalizeActionName('create_file')).toBe('createFile');
    expect(normalizeActionName('apply-patch')).toBe('applyPatch');
    expect(normalizeActionName('alreadyCamel')).toBe('alreadyCamel');
    expect(normalizeActionName('mixed_case-name')).toBe('mixedCaseName');
  });

  describe('classifySkillError', () => {
    test('classifies "Unknown action" as semantic', () => {
      expect(
        classifySkillError('Unknown action: "createFile". Supported: readRaw, readFile'),
      ).toBe('semantic');
    });

    test('classifies "missing required param" as semantic', () => {
      expect(classifySkillError('Missing required param "path"')).toBe('semantic');
    });

    test('classifies "action not available" as semantic', () => {
      expect(
        classifySkillError(
          'Action "createFile" is not available. Supported: readFile, listDir',
        ),
      ).toBe('semantic');
    });

    test('classifies validation rejection as semantic', () => {
      expect(
        classifySkillError(
          '[Skill fs-skill action="write" rejected: Missing required param "path"]',
        ),
      ).toBe('semantic');
    });

    test('classifies "does not support" as semantic', () => {
      expect(
        classifySkillError('Skill fs-skill does not support action "writeFile"'),
      ).toBe('semantic');
    });

    test('classifies "Supported:" marker as semantic', () => {
      expect(
        classifySkillError('[Skill fs-skill error]: Unknown action: "createFile". Supported: readRaw, readFile, deleteFile'),
      ).toBe('semantic');
    });

    // Phantom invocation errors — the model narrated the call instead of emitting the marker.
    test('classifies "no invocation marker was emitted" as semantic', () => {
      expect(
        classifySkillError(
          'Skill "editor-skill" was required but no invocation marker was emitted. ' +
            'The executor described the action in prose instead of calling the skill.',
        ),
      ).toBe('semantic');
    });

    test('classifies "described the action in prose" as semantic', () => {
      expect(
        classifySkillError('The executor described the action in prose instead of calling the skill.'),
      ).toBe('semantic');
    });

    test('classifies "was required but" prefix as semantic', () => {
      expect(
        classifySkillError('Skill "fs-skill" was required but no invocation marker was emitted.'),
      ).toBe('semantic');
    });

    test('classifies missing-hint detection message as semantic', () => {
      expect(
        classifySkillError('Step appears to require a skill invocation but none was made. Description: "Write file"'),
      ).toBe('semantic');
    });

    test('classifies empty error as transient', () => {
      expect(classifySkillError('')).toBe('transient');
    });

    test('classifies generic network errors as transient', () => {
      expect(classifySkillError('network timeout')).toBe('transient');
      expect(classifySkillError('connection refused')).toBe('transient');
      expect(classifySkillError('ECONNRESET')).toBe('transient');
    });

    test('classifies rate limit errors as transient', () => {
      expect(classifySkillError('rate limit exceeded')).toBe('transient');
    });
  });
});
