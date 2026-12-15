import { MUTATING_TOOLS, OPERATOR_TOOLS } from '../mcp/server.js';
import type { LoopMemory } from './memory.js';

export type GateDecision = { allowed: true } | { allowed: false; reason: string };

/**
 * Every tool call the model makes passes through here first.
 * The spec tells the model the rules; the gate makes breaking them impossible.
 */
export class ToolGate {
  private mutations = 0;

  constructor(
    private readonly memory: LoopMemory,
    private readonly inScope: ReadonlySet<string>,
    private readonly maxMutations: number,
  ) {}

  get mutationsUsed(): number {
    return this.mutations;
  }

  check(name: string, args: Record<string, unknown>): GateDecision {
    if (OPERATOR_TOOLS.has(name)) return { allowed: false, reason: `${name} is operator-only` };
    if (!MUTATING_TOOLS.has(name)) return { allowed: true };

    const id = typeof args.captureId === 'string' ? args.captureId : '';
    if (!this.inScope.has(id)) return { allowed: false, reason: `${id || 'unknown capture'} is not in this round's stuck list` };
    if (this.mutations >= this.maxMutations) return { allowed: false, reason: `mutation budget of ${this.maxMutations} exhausted` };

    if (name === 'requeue_capture') {
      const can = this.memory.canRequeue(id);
      if (!can.ok) return { allowed: false, reason: can.reason };
    }
    this.mutations += 1;
    return { allowed: true };
  }
}
