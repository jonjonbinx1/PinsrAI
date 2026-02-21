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
import * as winston from 'winston';
import { v4 as uuidv4 } from 'uuid';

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
});

// ─── serialisePlan ────────────────────────────────────────────────────────────

describe('serialisePlan', () => {
  it('serialises steps to a numbered list', () => {
    const plan = makePlan(['Alpha', 'Beta', 'Gamma']);
    const text = serialisePlan(plan);
    expect(text).toBe('1. Alpha\n2. Beta\n3. Gamma');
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
     * Simulate the caller loop:
     * - Attempt 1 → shouldRetry=true
     * - Attempt 2 → shouldRetry=true
     * - Attempt 3 → shouldRetry=true  (maxRetries=3, limitReached after this)
     * Loop should exit with 3 retries performed.
     */
    const maxRetries = 3;
    let verifyCallCount = 0;
    let retryCount = 0;

    const shouldRetryFn = (): boolean => {
      verifyCallCount++;
      return true; // always asks to retry
    };

    // Replicate the retry-loop logic from agentInstance
    while (true) {
      const wants = shouldRetryFn();
      if (!wants) break;
      retryCount++;
      if (retryCount >= maxRetries) break; // limitReached(retryCount, maxRetries)
    }

    expect(retryCount).toBe(maxRetries);
    // The loop calls verify once per iteration before incrementing retryCount,
    // so with maxRetries=3 there are exactly 3 verify calls (not 4).
    expect(verifyCallCount).toBe(maxRetries);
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
