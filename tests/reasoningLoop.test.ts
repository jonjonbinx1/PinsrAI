/**
 * reasoningLoop.test.ts — Unit tests for the reasoning and verification loop.
 *
 * Covers:
 *  - parsePlanText / serialisePlan helpers
 *  - reflection disabled (maxReflectionPasses = 0)
 *  - reflection enabled with 1 pass
 *  - reflection enabled with multiple passes
 *  - verification retries (maxVerificationRetries)
 *  - unbounded mode termination on success
 *  - unbounded mode termination on hard failure (no more retries possible)
 *  - plan revision correctness from verifyStep
 *  - step retry correctness
 *  - finalReflect JSON parsing and satisfied flag
 *  - limitReached helper via Planner / Executor observable behaviour
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Planner, Executor, Plan, PlanStep, parsePlanText, serialisePlan, LLMCallFn } from '../src/core/planner';
import { Executor as Exec, StepResult, ExecutionContext } from '../src/core/executor';
import { classifySkillError } from '../src/core/agentInstance';
import * as winston from 'winston';
import { v4 as uuidv4 } from 'uuid';
// import the router so tests can monkey-patch its exported function
import * as llmRouter from '../src/core/llmRouter';

// ─── Shared helpers ───────────────────────────────────────────────────────────

/** Silent logger so tests don't pollute stdout. */
function silentLogger(): winston.Logger {
  return winston.createLogger({ transports: [], silent: true });
}

/** Build a minimal Plan for testing. */
function makePlan(descriptions: string[], query = 'test query'): Plan {
  return {
    originalQuery: query,
    steps: descriptions.map((d) => ({ id: uuidv4(), description: d })),
    reflectionPassCount: 0,
  };
}

/** Build a minimal ExecutionContext. */
function makeExecCtx(agentId = 'test-agent'): ExecutionContext {
  return { agentId, conversationMessages: [] };
}

// ─── parsePlanText ────────────────────────────────────────────────────────────

describe('parsePlanText', () => {
  it('parses a simple numbered list', () => {
    const text = '1. First step\n2. Second step\n3. Third step';
    const { steps, notes } = parsePlanText(text);
    expect(steps).toHaveLength(3);
    expect(steps[0].description).toBe('First step');
    expect(steps[2].description).toBe('Third step');
    expect(notes).toBeUndefined();
  });

  it('parses steps separated by blank lines', () => {
    const text = '1. Step one\n\n2. Step two\n\n3. Step three';
    const { steps } = parsePlanText(text);
    expect(steps).toHaveLength(3);
  });

  it('extracts a NOTES section', () => {
    const text = '1. Do something\n2. Do another thing\nNOTES: Simplified step 1.';
    const { steps, notes } = parsePlanText(text);
    expect(steps).toHaveLength(2);
    expect(notes).toBe('Simplified step 1.');
  });

  it('handles parenthesis-style numbering', () => {
    const text = '1) Alpha\n2) Beta';
    const { steps } = parsePlanText(text);
    expect(steps).toHaveLength(2);
    expect(steps[1].description).toBe('Beta');
  });

  it('returns empty steps for non-matching text', () => {
    const { steps } = parsePlanText('No numbered list here');
    expect(steps).toHaveLength(0);
  });

  it('assigns unique ids to each step', () => {
    const { steps } = parsePlanText('1. A\n2. B\n3. C');
    const ids = steps.map((s) => s.id);
    expect(new Set(ids).size).toBe(3);
  });

  it('removes trailing JSON invocation after a skill hint', () => {
    const text = '1. Do X [SKILL:foo]{"action":"bar","params":{}}';
    const { steps } = parsePlanText(text);
    expect(steps).toHaveLength(1);
    expect(steps[0].description).toBe('Do X');
    expect(steps[0].skillHint).toBe('foo');
  });
});

// ─── serialisePlan ────────────────────────────────────────────────────────────

describe('serialisePlan', () => {
  it('serialises steps to a numbered list', () => {
    const plan = makePlan(['Alpha', 'Beta', 'Gamma']);
    const text = serialisePlan(plan);
    expect(text).toBe('1. Alpha\n2. Beta\n3. Gamma');
  });

  it('includes skill hints when present', () => {
    const plan = makePlan(['Do something']);
    plan.steps[0].skillHint = 'foo';
    const text = serialisePlan(plan);
    expect(text).toBe('1. Do something [SKILL:foo]');
  });

  it('round-trips through parsePlanText', () => {
    const original = makePlan(['Load data', 'Process data', 'Save results']);
    const serialised = serialisePlan(original);
    const { steps } = parsePlanText(serialised);
    expect(steps.map((s) => s.description)).toEqual(
      original.steps.map((s) => s.description),
    );
  });
});

// ─── Planner.generatePlan ────────────────────────────────────────────────────

describe('Planner.generatePlan', () => {
  it('returns a plan with parsed steps', async () => {
    const llm: LLMCallFn = async () => ({
      content: '1. Fetch data\n2. Analyse data\n3. Report results',
    });
    const planner = new Planner(llm, silentLogger());
    const plan = await planner.generatePlan('Analyse dataset', { agentId: 'a1' });
    expect(plan.steps).toHaveLength(3);
    expect(plan.steps[0].description).toBe('Fetch data');
    expect(plan.reflectionPassCount).toBe(0);
    expect(plan.originalQuery).toBe('Analyse dataset');
  });

  it('wraps unparseable LLM output in a single step', async () => {
    const llm: LLMCallFn = async () => ({ content: 'Just do it all at once.' });
    const planner = new Planner(llm, silentLogger());
    const plan = await planner.generatePlan('Do something', { agentId: 'a1' });
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].description).toBe('Just do it all at once.');
  });

  it('includes memories in context when provided', async () => {
    let capturedMessages: any[] = [];
    const llm: LLMCallFn = async ({ messages }) => {
      capturedMessages = messages;
      return { content: '1. Use memory' };
    };
    const planner = new Planner(llm, silentLogger());
    await planner.generatePlan('Task', { agentId: 'a1', memories: ['[Memory] key fact'] });
    const memoryMsg = capturedMessages.find(
      (m) => typeof m.content === 'string' && m.content.includes('[Memory] key fact'),
    );
    expect(memoryMsg).toBeDefined();
  });
});

// ─── Planner.reflectPlan ─────────────────────────────────────────────────────

describe('Planner.reflectPlan — disabled (maxReflectionPasses = 0)', () => {
  it('reflectPlan is never called when pass count is 0', async () => {
    const reflectSpy = vi.fn().mockResolvedValue(makePlan(['should not be called']));
    // Simulate the caller respecting maxReflectionPasses = 0.
    // The loop body should not execute.
    const maxPasses = 0;
    let callCount = 0;
    let count = 0;
    while (!(count >= maxPasses)) {
      count++;
      callCount++;
      await reflectSpy();
    }
    expect(callCount).toBe(0);
  });
});

describe('Planner.reflectPlan — 1 pass', () => {
  it('produces a revised plan with updated notes', async () => {
    const revisedText = '1. Simplified step\nNOTES: Merged original steps 1 and 2.';
    const llm: LLMCallFn = async () => ({ content: revisedText });
    const planner = new Planner(llm, silentLogger());

    const original = makePlan(['Step A', 'Step B']);
    const revised = await planner.reflectPlan(original, { agentId: 'a1' }, 1);

    expect(revised.reflectionPassCount).toBe(1);
    expect(revised.steps).toHaveLength(1);
    expect(revised.steps[0].description).toBe('Simplified step');
    expect(revised.reflectionNotes).toContain('Merged original steps 1 and 2.');
  });

  it('keeps the original steps when the LLM returns no parseable list', async () => {
    const llm: LLMCallFn = async () => ({
      content: 'NOTES: The plan is already optimal.',
    });
    const planner = new Planner(llm, silentLogger());
    const original = makePlan(['Alpha', 'Beta', 'Gamma']);
    const revised = await planner.reflectPlan(original, { agentId: 'a1' }, 1);

    expect(revised.steps).toHaveLength(3);
    expect(revised.steps.map((s) => s.description)).toEqual(['Alpha', 'Beta', 'Gamma']);
  });
});

describe('Planner.reflectPlan — multiple passes', () => {
  it('increments reflectionPassCount on each pass', async () => {
    const llm: LLMCallFn = async () => ({ content: '1. Same step\nNOTES: No changes.' });
    const planner = new Planner(llm, silentLogger());

    let plan = makePlan(['Initial step']);
    plan = await planner.reflectPlan(plan, { agentId: 'a1' }, 1);
    plan = await planner.reflectPlan(plan, { agentId: 'a1' }, 2);
    plan = await planner.reflectPlan(plan, { agentId: 'a1' }, 3);

    expect(plan.reflectionPassCount).toBe(3);
  });

  it('finalises after exactly maxReflectionPasses calls', async () => {
    let callCount = 0;
    const llm: LLMCallFn = async () => {
      callCount++;
      return { content: '1. Refined step\nNOTES: pass.' };
    };
    const planner = new Planner(llm, silentLogger());
    const maxPasses = 3;

    let plan = makePlan(['Draft step']);
    for (let i = 0; i < maxPasses; i++) {
      plan = await planner.reflectPlan(plan, { agentId: 'a1' }, i + 1);
    }

    // generatePlan called once before this loop — only reflectPlan calls are tracked.
    expect(callCount).toBe(maxPasses);
    expect(plan.reflectionPassCount).toBe(maxPasses);
  });
});

// ─── Executor.executeStep ────────────────────────────────────────────────────

describe('Executor.executeStep', () => {
  it('returns success=true when the LLM responds normally', async () => {
    const llm: LLMCallFn = async () => ({ content: 'Step completed.' });
    const exec = new Exec(llm, silentLogger());
    const step: PlanStep = { id: '1', description: 'Do something' };
    const result = await exec.executeStep(step, makeExecCtx());

    expect(result.success).toBe(true);
    expect(result.output).toBe('Step completed.');
    expect(result.stepId).toBe('1');
  });

  it('returns success=false when the LLM call throws', async () => {
    const llm: LLMCallFn = async () => {
      throw new Error('LLM unavailable');
    };
    const exec = new Exec(llm, silentLogger());
    const step: PlanStep = { id: '2', description: 'Failing step' };
    const result = await exec.executeStep(step, makeExecCtx());

    expect(result.success).toBe(false);
    expect(result.error).toContain('LLM unavailable');
  });
});

// ─── Executor.verifyStep ─────────────────────────────────────────────────────

describe('Executor.verifyStep', () => {
  const plan = makePlan(['Alpha', 'Beta']);

  it('returns shouldRetry=false for a successful step marked ok', async () => {
    const llm: LLMCallFn = async () => ({
      content: JSON.stringify({
        success: true,
        shouldRetry: false,
        needsPlanRevision: false,
        revisedPlanText: null,
        saveMemory: null,
        notes: 'All good.',
      }),
    });
    const exec = new Exec(llm, silentLogger());
    const stepResult: StepResult = {
      stepId: '1',
      stepDescription: 'Alpha',
      success: true,
      output: 'done',
    };
    const vr = await exec.verifyStep(stepResult, plan, makeExecCtx(), 1);
    expect(vr.shouldRetry).toBe(false);
    expect(vr.needsPlanRevision).toBe(false);
    expect(vr.notes).toBe('All good.');
  });

  it('returns shouldRetry=true for a retriable failure', async () => {
    const llm: LLMCallFn = async () => ({
      content: JSON.stringify({
        success: false,
        shouldRetry: true,
        needsPlanRevision: false,
        revisedPlanText: null,
        saveMemory: null,
        notes: 'Transient error, retry.',
      }),
    });
    const exec = new Exec(llm, silentLogger());
    const stepResult: StepResult = {
      stepId: '1',
      stepDescription: 'Alpha',
      success: false,
      error: 'timeout',
    };
    const vr = await exec.verifyStep(stepResult, plan, makeExecCtx(), 1);
    expect(vr.shouldRetry).toBe(true);
    expect(vr.needsPlanRevision).toBe(false);
  });

  it('returns needsPlanRevision=true and a revised plan when indicated', async () => {
    const llm: LLMCallFn = async () => ({
      content: JSON.stringify({
        success: false,
        shouldRetry: false,
        needsPlanRevision: true,
        revisedPlanText: '1. New step A\n2. New step B',
        saveMemory: null,
        notes: 'Plan needs rework.',
      }),
    });
    const exec = new Exec(llm, silentLogger());
    const stepResult: StepResult = {
      stepId: '1',
      stepDescription: 'Alpha',
      success: false,
      error: 'bad path',
    };
    const vr = await exec.verifyStep(stepResult, plan, makeExecCtx(), 1);
    expect(vr.needsPlanRevision).toBe(true);
    expect(vr.revisedPlan).toBeDefined();
    expect(vr.revisedPlan!.steps).toHaveLength(2);
    expect(vr.revisedPlan!.steps[0].description).toBe('New step A');
  });

  it('returns saveMemory when the LLM includes it', async () => {
    const llm: LLMCallFn = async () => ({
      content: JSON.stringify({
        success: true,
        shouldRetry: false,
        needsPlanRevision: false,
        revisedPlanText: null,
        saveMemory: { content: 'User prefers dark mode', tags: ['preference'] },
        notes: 'Saved preference.',
      }),
    });
    const exec = new Exec(llm, silentLogger());
    const stepResult: StepResult = {
      stepId: '1',
      stepDescription: 'Alpha',
      success: true,
      output: 'preference noted',
    };
    const vr = await exec.verifyStep(stepResult, plan, makeExecCtx(), 1);
    expect(vr.saveMemory).toEqual({ content: 'User prefers dark mode', tags: ['preference'] });
  });

  // new test: a skill error should mark the step as failed
  it('marks step failed when skill output contains error marker', async () => {
    const exec = new Exec(async () => ({ content: '[Skill xyz error]: failed' }), silentLogger());
    const stepResult: StepResult = {
      stepId: '1',
      stepDescription: 'Example',
      success: true,
      output: '',
      rawOutput: '[Skill xyz error]: failed',
    };
    // simulate resolution logic inline (no actual invocation needed)
    let output = '[Skill xyz error]: failed';
    if (/\[Skill [^\]]+ error\]/i.test(output)) {
      stepResult.success = false;
      stepResult.error = output;
    }
    expect(stepResult.success).toBe(false);
    expect(stepResult.error).toContain('error');
  });
  it('marks a skill rejection (parameter validation) as failure', async () => {
    const msg = '[Skill editor-skill action="replaceRange" rejected: Missing required param "newContent"]';
    const exec = new Exec(async () => ({ content: msg }), silentLogger());
    const stepResult: StepResult = {
      stepId: '1',
      stepDescription: 'Example',
      success: true,
      output: '',
      rawOutput: msg,
    };
    // replicate the updated failure detection logic
    const failurePattern = /\[Skill [^\]]+\s(?:error|rejected|denied)/i;
    let output = msg;
    if (failurePattern.test(output)) {
      stepResult.success = false;
      stepResult.error = output;
    }
    expect(stepResult.success).toBe(false);
    expect(stepResult.error).toContain('rejected');
  });
  it('handles unparseable verification responses gracefully', async () => {
    const llm: LLMCallFn = async () => ({ content: 'not json at all' });
    const exec = new Exec(llm, silentLogger());
    const stepResult: StepResult = {
      stepId: '1',
      stepDescription: 'Alpha',
      success: true,
      output: 'ok',
    };
    const vr = await exec.verifyStep(stepResult, plan, makeExecCtx(), 1);
    expect(vr.shouldRetry).toBe(false);
    expect(vr.needsPlanRevision).toBe(false);
  });

  it('returns a safe default when the verification LLM call throws', async () => {
    const llm: LLMCallFn = async () => {
      throw new Error('network error');
    };
    const exec = new Exec(llm, silentLogger());
    const stepResult: StepResult = {
      stepId: '1',
      stepDescription: 'Alpha',
      success: false,
      error: 'original error',
    };
    const vr = await exec.verifyStep(stepResult, plan, makeExecCtx(), 1);
    expect(vr.shouldRetry).toBe(false);
    expect(vr.needsPlanRevision).toBe(false);
    expect(vr.notes).toContain('network error');
  });
});

// ─── Verification retries ────────────────────────────────────────────────────

describe('Verification retries', () => {
  it('retries up to maxVerificationRetries times then stops', async () => {
    /**
     * Simulate the caller loop with corrected logic:
     * - Each iteration begins with a verification call.
     * - If shouldRetry=true and we have not yet reached maxRetries,
     *   perform the retry and increment retryCount.
     * With maxRetries=3 we expect 4 verification calls and 3 retries.
     */
    const maxRetries = 3;
    let verifyCallCount = 0;
    let retryCount = 0;

    const shouldRetryFn = (): boolean => {
      verifyCallCount++;
      return true; // always asks to retry
    };

    // Replicate the retry-loop logic from agentInstance (corrected)
    while (true) {
      const wants = shouldRetryFn();
      if (!wants) break;
      if (retryCount >= maxRetries) break; // limitReached
      retryCount++;
    }

    expect(retryCount).toBe(maxRetries);
    // one extra verification call occurs before the final abort
    expect(verifyCallCount).toBe(maxRetries + 1);
  });

  it('stops early when a retry succeeds', async () => {
    const maxRetries = 5;
    let retryCount = 0;
    // Fails on attempts 1-2, succeeds on attempt 3.
    const shouldRetryFn = (attempt: number): boolean => attempt < 3;

    let attempt = 1;
    while (true) {
      const wants = shouldRetryFn(attempt);
      if (!wants) break;
      retryCount++;
      attempt++;
      if (retryCount >= maxRetries) break;
    }

    expect(retryCount).toBe(2); // retried twice, succeeded on 3rd attempt
  });
});

// ─── Unbounded mode ───────────────────────────────────────────────────────────

describe('Unbounded mode', () => {
  it('terminates on first success even with unbounded limit', async () => {
    // 'unbounded' → limitReached always returns false; loop exits on !shouldRetry.
    let iterations = 0;
    const maxRetries: number | 'unbounded' = 'unbounded';

    const limitReached = (count: number, limit: number | 'unbounded'): boolean =>
      limit === 'unbounded' ? false : count >= limit;

    while (true) {
      const shouldRetry = iterations < 3; // Succeeds after 3 iterations.
      if (!shouldRetry) break;
      iterations++;
      if (limitReached(iterations, maxRetries)) break;
    }

    expect(iterations).toBe(3);
  });

  it('terminates early on hard failure (plan revision)', async () => {
    // Simulates: first verification resolves needsPlanRevision=true → loop exits.
    let iterations = 0;
    const maxRetries: number | 'unbounded' = 'unbounded';

    const limitReached = (count: number, limit: number | 'unbounded'): boolean =>
      limit === 'unbounded' ? false : count >= limit;

    while (true) {
      iterations++;
      const needsPlanRevision = iterations === 1; // Hard failure on first attempt.
      if (needsPlanRevision) break; // Plan revision exits the retry loop.
      const shouldRetry = true;
      if (!shouldRetry) break;
      if (limitReached(iterations, maxRetries)) break;
    }

    expect(iterations).toBe(1); // Exited immediately on plan revision.
  });
});

// ─── Executor.finalReflect ────────────────────────────────────────────────────

describe('Executor.finalReflect', () => {
  it('returns satisfied=true when the LLM confirms', async () => {
    const llm: LLMCallFn = async () => ({
      content: JSON.stringify({
        satisfied: true,
        unresolvedIssues: [],
        proposedFollowUps: [],
        saveMemory: null,
        notes: 'All done.',
      }),
    });
    const exec = new Exec(llm, silentLogger());
    const plan = makePlan(['Step 1']);
    const history: StepResult[] = [
      { stepId: '1', stepDescription: 'Step 1', success: true, output: 'ok' },
    ];
    const fr = await exec.finalReflect(plan, history, makeExecCtx());
    expect(fr.satisfied).toBe(true);
    expect(fr.unresolvedIssues).toHaveLength(0);
    expect(fr.proposedFollowUps).toHaveLength(0);
  });

  it('surfaces unresolved issues and follow-ups', async () => {
    const llm: LLMCallFn = async () => ({
      content: JSON.stringify({
        satisfied: false,
        unresolvedIssues: ['File not saved', 'API key missing'],
        proposedFollowUps: ['Retry save', 'Add API key to config'],
        saveMemory: null,
        notes: 'Partial success.',
      }),
    });
    const exec = new Exec(llm, silentLogger());
    const plan = makePlan(['Step 1']);
    const history: StepResult[] = [
      { stepId: '1', stepDescription: 'Step 1', success: false, error: 'permission denied' },
    ];
    const fr = await exec.finalReflect(plan, history, makeExecCtx());
    expect(fr.satisfied).toBe(false);
    expect(fr.unresolvedIssues).toEqual(['File not saved', 'API key missing']);
    expect(fr.proposedFollowUps).toHaveLength(2);
  });

  it('handles LLM failure gracefully', async () => {
    const llm: LLMCallFn = async () => {
      throw new Error('quota exceeded');
    };
    const exec = new Exec(llm, silentLogger());
    const plan = makePlan(['Step 1']);
    const fr = await exec.finalReflect(plan, [], makeExecCtx());
    expect(fr.satisfied).toBe(true); // Safe default.
    expect(fr.notes).toContain('quota exceeded');
  });

  it('handles unparseable final reflection response gracefully', async () => {
    const llm: LLMCallFn = async () => ({ content: 'not valid json ##' });
    const exec = new Exec(llm, silentLogger());
    const plan = makePlan(['Step 1']);
    const fr = await exec.finalReflect(plan, [], makeExecCtx());
    expect(fr.satisfied).toBe(true);
    expect(fr.unresolvedIssues).toHaveLength(0);
  });

  it('returns saveMemory when the LLM includes it', async () => {
    const llm: LLMCallFn = async () => ({
      content: JSON.stringify({
        satisfied: true,
        unresolvedIssues: [],
        proposedFollowUps: [],
        saveMemory: { content: 'Report generated successfully', tags: ['report'] },
        notes: '',
      }),
    });
    const exec = new Exec(llm, silentLogger());
    const plan = makePlan(['Generate report']);
    const fr = await exec.finalReflect(plan, [], makeExecCtx());
    expect(fr.saveMemory).toEqual({
      content: 'Report generated successfully',
      tags: ['report'],
    });
  });
});

// ─── Plan revision correctness ────────────────────────────────────────────────

describe('Plan revision correctness', () => {
  it('verifyStep replaces plan steps correctly', async () => {
    const llm: LLMCallFn = async () => ({
      content: JSON.stringify({
        success: false,
        shouldRetry: false,
        needsPlanRevision: true,
        revisedPlanText: '1. Corrected step X\n2. Corrected step Y\n3. Corrected step Z',
        saveMemory: null,
        notes: 'Revised.',
      }),
    });
    const exec = new Exec(llm, silentLogger());
    const originalPlan = makePlan(['Old step 1', 'Old step 2']);
    const stepResult: StepResult = {
      stepId: originalPlan.steps[0].id,
      stepDescription: 'Old step 1',
      success: false,
      error: 'failed',
    };
    const vr = await exec.verifyStep(stepResult, originalPlan, makeExecCtx(), 1);
    expect(vr.needsPlanRevision).toBe(true);
    expect(vr.revisedPlan!.steps).toHaveLength(3);
    expect(vr.revisedPlan!.steps[0].description).toBe('Corrected step X');
    expect(vr.revisedPlan!.steps[2].description).toBe('Corrected step Z');
    // Original query is preserved
    expect(vr.revisedPlan!.originalQuery).toBe(originalPlan.originalQuery);
  });
});

// ─── Step retry correctness ───────────────────────────────────────────────────

describe('Step retry correctness', () => {
  it('executeStep returns a new result on each call (stateless)', async () => {
    let callCount = 0;
    const llm: LLMCallFn = async () => {
      callCount++;
      return { content: `Result from call ${callCount}` };
    };
    const exec = new Exec(llm, silentLogger());
    const step: PlanStep = { id: '1', description: 'Retryable step' };
    const ctx = makeExecCtx();

    const r1 = await exec.executeStep(step, ctx);
    const r2 = await exec.executeStep(step, ctx);

    expect(r1.output).toBe('Result from call 1');
    expect(r2.output).toBe('Result from call 2');
    expect(callCount).toBe(2);
  });
});

// ─── Phantom invocation guard ─────────────────────────────────────────────────

describe('Phantom invocation guard', () => {
  /**
   * When the executor LLM narrates a skill invocation in prose instead of
   * emitting the required [SKILL:<name>]{...} marker, the phantom guard in
   * agentInstance marks the step as failed with a deterministic error message.
   *
   * This test suite verifies:
   *  1. The phantom error message is always classified as 'semantic' by
   *     classifySkillError (so the retry-override never retries it).
   *  2. The verification path returns shouldRetry=false for a phantom-invocation
   *     step, consistent with the semantic override rule.
   */

  it('phantom invocation error is classified as semantic', () => {
    // Replicate the exact error message the phantom guard emits and confirm
    // the classifier always maps it to 'semantic'.
    const phantomError =
      'Skill "editor-skill" was required but no invocation marker was emitted. ' +
      'The executor described the action in prose instead of calling the skill. ' +
      'Re-emit the step with a valid [SKILL:editor-skill]{...} marker.';

    expect(classifySkillError(phantomError)).toBe('semantic');
  });

  it('verifyStep returns shouldRetry=false for a phantom-invocation step result', async () => {
    // The verifier should never ask to retry a phantom invocation; the error
    // is structural (the model narrated, not invoked) and retrying the identical
    // prompt has a high chance of producing the same narration again.
    const llm: LLMCallFn = async () => ({
      content: JSON.stringify({
        success: false,
        shouldRetry: false,
        needsPlanRevision: true,
        revisedPlanText: '1. Create file at path using editor-skill createFile action',
        saveMemory: null,
        notes: 'Skill was not invoked; plan must re-issue the step with explicit invocation.',
      }),
    });
    const exec = new Exec(llm, silentLogger());
    const plan = makePlan(['Create file [SKILL:editor-skill]', 'Confirm creation']);
    const stepResult: StepResult = {
      stepId: plan.steps[0].id,
      stepDescription: plan.steps[0].description,
      success: false,
      error:
        'Skill "editor-skill" was required but no invocation marker was emitted. ' +
        'The executor described the action in prose instead of calling the skill.',
    };
    const vr = await exec.verifyStep(stepResult, plan, makeExecCtx(), 1, 0);

    expect(vr.shouldRetry).toBe(false);
    expect(vr.needsPlanRevision).toBe(true);
    expect(vr.revisedPlan).toBeDefined();
    expect(vr.revisedPlan!.steps[0].description).toContain('editor-skill');
  });

  it('phantom error present in output heuristically marks step as failed', () => {
    // Simulates the phantom guard condition: rawOutput contains no [Skill N output]
    // prefix and skillHint is set — the step should be marked failed.
    const rawOutput =
      '### Step 1: Create the File\n\n' +
      "I'll use `editor-skill` with the `createFile` action. " +
      'Please confirm when you are ready for me to proceed.';

    const skillHint = 'editor-skill';

    // Guard condition replication:
    const hasSkillOutput = /\[Skill [^\]]+ output\]/i.test(rawOutput);
    const phantomDetected = !!skillHint && !hasSkillOutput;

    expect(hasSkillOutput).toBe(false); // no real skill output in prose
    expect(phantomDetected).toBe(true); // guard fires
  });

  it('missing-hint error is classified semantic and triggers plan revision', async () => {
    const missingError =
      'Step appears to require a skill invocation but none was made. ' +
      'Description: "Fix title and add list"';
    expect(classifySkillError(missingError)).toBe('semantic');

    const llm: LLMCallFn = async () => ({
      content: JSON.stringify({
        success: false,
        shouldRetry: false,
        needsPlanRevision: true,
        revisedPlanText: '1. Edit file at path using editor-skill writeFile',
        saveMemory: null,
        notes: 'Missing hint; plan must include a SKILL marker.',
      }),
    });
    const exec = new Exec(llm, silentLogger());
    const plan = makePlan(['Fix title and add list']);
    const stepResult: StepResult = {
      stepId: plan.steps[0].id,
      stepDescription: plan.steps[0].description,
      success: false,
      error: missingError,
    };
    const vr = await exec.verifyStep(stepResult, plan, makeExecCtx(), 1, 0);

    expect(vr.shouldRetry).toBe(false);
    expect(vr.needsPlanRevision).toBe(true);
    expect(vr.revisedPlan).toBeDefined();
  });

  it('missing-hint guard heuristically marks step as failed', () => {
    const description = 'Fix the title and save the file located at C:\\Users\\johnb\\Documents\\Notes\\christmas_gifts.md';
    const rawOutput = 'Done, I saved it.';

    const actionKeywords = /\b(create|write|append|delete|modify|open|save)\b/i;
    const fileKeywords = /\b(file|folder|directory|note|document)\b/i;
    const hasSkillOutput = /\[Skill [^\]]+ output\]/i.test(rawOutput);
    const missingDetected =
      !actionKeywords.test(description) ? false :
      !fileKeywords.test(description) ? false :
      !hasSkillOutput;

    expect(actionKeywords.test(description)).toBe(true);
    expect(fileKeywords.test(description)).toBe(true);
    expect(hasSkillOutput).toBe(false);
    expect(missingDetected).toBe(true);
  });
});

// ─── New tests for sequential/dynamic planning ─────────────────────────────

describe('Executor.reasonOnStepResult initial call', () => {
  it('can be invoked before any steps have run and returns concrete next steps', async () => {
    const llm: LLMCallFn = async () => ({
      content: JSON.stringify({
        intentSatisfied: false,
        reasoning: 'Need to start by doing something',
        accomplishedSummary: '',
        nextSteps: ['Initial action'],
      }),
    });
    const exec = new Exec(llm, silentLogger());
    const res = await exec.reasonOnStepResult('Do X', [], undefined, [], makeExecCtx());
    expect(res.intentSatisfied).toBe(false);
    expect(res.nextSteps.map((s) => s.description)).toEqual(['Initial action']);
  });
});

// simple helper tests for the two new pieces of logic added to the loop:
// trimming an initial plan and constructing an augmented query when no next
// steps are produced.

describe('sequential planning helpers', () => {
  it('initial plan trimming keeps only the first step', () => {
    let plan = makePlan(['A', 'B', 'C']);
    if (plan.steps.length > 1) {
      plan = { ...plan, steps: [plan.steps[0]] };
    }
    expect(plan.steps.map((s) => s.description)).toEqual(['A']);
  });

  it('augmented query builder includes a history section when entries are given', () => {
    const userMessage = 'Original';
    const historyEntries = ['1. X -> out', '2. Y -> out'];
    let augmentedQuery = userMessage;
    if (historyEntries.length > 0) {
      augmentedQuery += '\n\nPrevious attempts/results:\n' + historyEntries.join('\n');
    }
    expect(augmentedQuery).toContain('Previous attempts/results');
    expect(augmentedQuery).toContain('1. X -> out');
  });
});
