import { afterEach, describe, expect, it } from 'vitest';
import { runLoop } from '../src/loop/runner.js';
import { LoopMemory } from '../src/loop/memory.js';
import { ToolGate } from '../src/loop/gate.js';
import { verifyRound } from '../src/loop/verifier.js';
import { OfflineRunbookModel } from '../src/loop/models/offline.js';
import { REPORT_TOOL } from '../src/loop/agent.js';
import { connectedTools, ScriptedModel } from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

describe('the full loop', () => {
  it('clears the queue: fixes what it can, escalates what it cannot, waits on live uploads', async () => {
    const t = await connectedTools(); close = t.close;
    const summary = await runLoop({ model: new OfflineRunbookModel(), tools: t.tools, memory: LoopMemory.inMemory() });

    expect(summary.stopReason).toBe('queue_clear');
    expect(t.world.slackOutbox.map((m) => m.captureId).sort()).toEqual(['CAP-102', 'CAP-103']);
    expect(t.world.getCapture('CAP-101').status).toBe('completed');
    expect(t.world.getCapture('CAP-104').status).toBe('completed');
    expect(t.world.getCapture('CAP-104').requeueCount).toBe(0);
  });

  it('stops on no progress and escalates the remainder when the agent does nothing useful', async () => {
    const t = await connectedTools(); close = t.close;
    const lazy = { label: 'lazy', create: async () => ({
      content: [{ type: 'tool_use' as const, id: 'r', name: REPORT_TOOL, input: { items: [] } }],
      stopReason: 'tool_use', usage: { inputTokens: 0, outputTokens: 0 },
    }) };
    const summary = await runLoop({ model: lazy, tools: t.tools, memory: LoopMemory.inMemory(), config: { noProgressLimit: 2 } });

    expect(summary.stopReason).toBe('no_progress');
    expect(t.world.listStuck()).toHaveLength(0); // nothing silently dropped
  });
});

describe('cost limits', () => {
  it('stops the run and escalates everything left when the token budget runs out', async () => {
    const t = await connectedTools(); close = t.close;
    const chatty = { label: 'chatty', create: async () => ({
      content: [{ type: 'text' as const, text: 'Thinking very hard...' }],
      stopReason: 'end_turn', usage: { inputTokens: 40_000, outputTokens: 20_000 },
    }) };
    const summary = await runLoop({ model: chatty, tools: t.tools, memory: LoopMemory.inMemory(), config: { maxTokensPerRun: 100_000 } });

    expect(summary.stopReason).toBe('token_budget');
    expect(summary.tokensUsed).toBe(120_000); // stopped on the turn that crossed the line
    expect(t.world.slackOutbox).toHaveLength(5); // nothing silently dropped
  });
});

describe('verifier', () => {
  it('rejects a claim the world does not back up', async () => {
    const t = await connectedTools(); close = t.close;
    const verdicts = await verifyRound(['CAP-101', 'CAP-105'], [
      { captureId: 'CAP-101', outcome: 'requeued', rootCause: 'worker timeout', evidence: 'trust me' },
    ], t.tools);

    expect(verdicts).toEqual([
      expect.objectContaining({ captureId: 'CAP-101', verdict: 'failed' }),
      expect.objectContaining({ captureId: 'CAP-105', verdict: 'missing' }),
    ]);
  });
});

describe('tool gate', () => {
  it('blocks a third requeue even if the model insists', () => {
    const memory = LoopMemory.inMemory();
    for (const round of [1, 2]) {
      memory.record(round, { captureId: 'CAP-103', claimed: 'requeued', verdict: 'failed', detail: '' }, undefined);
    }
    const gate = new ToolGate(memory, new Set(['CAP-103']), 10);
    expect(gate.check('requeue_capture', { captureId: 'CAP-103' })).toEqual({ allowed: false, reason: 'CAP-103 is marked do-not-retry' });
    expect(gate.check('escalate_capture', { captureId: 'CAP-103' })).toEqual({ allowed: true });
  });

  it('enforces the mutation budget, scope, and operator-only tools', () => {
    const gate = new ToolGate(LoopMemory.inMemory(), new Set(['CAP-101']), 1);
    expect(gate.check('sim_advance_time', {}).allowed).toBe(false);
    expect(gate.check('requeue_capture', { captureId: 'CAP-999' }).allowed).toBe(false);
    expect(gate.check('requeue_capture', { captureId: 'CAP-101' }).allowed).toBe(true);
    expect(gate.check('escalate_capture', { captureId: 'CAP-101' })).toEqual({ allowed: false, reason: 'mutation budget of 1 exhausted' });
    expect(gate.check('get_capture', { captureId: 'CAP-101' }).allowed).toBe(true);
  });

  it('feeds a blocked call back to the model instead of executing it', async () => {
    const t = await connectedTools(); close = t.close;
    const model = new ScriptedModel([
      [{ type: 'tool_use', id: 'a', name: 'requeue_capture', input: { captureId: 'CAP-102' } }],
      [{ type: 'tool_use', id: 'b', name: REPORT_TOOL, input: { items: [] } }],
    ]);
    const memory = LoopMemory.inMemory();
    memory.record(1, { captureId: 'CAP-102', claimed: 'requeued', verdict: 'failed', detail: '' }, undefined);
    memory.record(2, { captureId: 'CAP-102', claimed: 'requeued', verdict: 'failed', detail: '' }, undefined);
    await runLoop({ model, tools: t.tools, memory, config: { maxRounds: 1 } });
    expect(t.world.getCapture('CAP-102').requeueCount).toBe(0);
  });
});
