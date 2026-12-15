import { z } from 'zod';
import { log } from './logger.js';
import type { ToolGate } from './gate.js';
import type { ModelClient, ReportItem, ToolDef, ToolExecutor, ToolResultBlock, Turn } from './types.js';

export const REPORT_TOOL = 'submit_round_report';

const reportSchema = z.object({
  items: z.array(z.object({
    captureId: z.string(),
    outcome: z.enum(['requeued', 'escalated', 'waiting']),
    rootCause: z.string().min(5),
    evidence: z.string().min(5),
  })),
});

export const reportToolDef: ToolDef = {
  name: REPORT_TOOL,
  description: 'Submit the round report. Call exactly once, after all actions, with one item per stuck capture.',
  input_schema: z.toJSONSchema(reportSchema) as Record<string, unknown>,
};

export class RoundBudgetExceeded extends Error {
  constructor(turns: number) {
    super(`Agent did not submit a report within ${turns} turns`);
    this.name = 'RoundBudgetExceeded';
  }
}

export class TokenBudgetExceeded extends Error {
  constructor(readonly used: number, readonly budget: number) {
    super(`Token budget exhausted: ${used} used of ${budget}`);
    this.name = 'TokenBudgetExceeded';
  }
}

export interface RoundResult {
  report: ReportItem[];
  toolCalls: number;
  blockedCalls: number;
  tokens: { input: number; output: number };
}

/**
 * One round of the inner agent loop: model thinks → calls tools → reads results → repeats,
 * until it submits a report or runs out of turns.
 */
export async function runAgentRound(opts: {
  model: ModelClient;
  tools: ToolExecutor;
  toolDefs: ToolDef[];
  gate: ToolGate;
  system: string;
  prompt: string;
  maxTurns: number;
  /** Tokens this round may spend; the runner passes what is left of the run's budget. */
  maxTokens: number;
}): Promise<RoundResult> {
  const messages: Turn[] = [{ role: 'user', content: [{ type: 'text', text: opts.prompt }] }];
  const defs = [...opts.toolDefs, reportToolDef];
  const result: RoundResult = { report: [], toolCalls: 0, blockedCalls: 0, tokens: { input: 0, output: 0 } };

  for (let turn = 1; turn <= opts.maxTurns; turn++) {
    const res = await opts.model.create({ system: opts.system, tools: defs, messages });
    result.tokens.input += res.usage.inputTokens;
    result.tokens.output += res.usage.outputTokens;
    const used = result.tokens.input + result.tokens.output;
    if (used > opts.maxTokens) throw new TokenBudgetExceeded(used, opts.maxTokens);
    messages.push({ role: 'assistant', content: res.content });

    for (const block of res.content) {
      if (block.type === 'text' && block.text.trim()) log('model', block.text.trim().replace(/\s+/g, ' ').slice(0, 220));
    }

    const toolUses = res.content.filter((b) => b.type === 'tool_use');
    if (toolUses.length === 0) {
      messages.push({ role: 'user', content: [{ type: 'text', text: `You must finish by calling ${REPORT_TOOL}.` }] });
      continue;
    }

    const results: ToolResultBlock[] = [];
    for (const use of toolUses) {
      if (use.name === REPORT_TOOL) {
        const parsed = reportSchema.safeParse(use.input);
        if (!parsed.success) {
          results.push({ type: 'tool_result', tool_use_id: use.id, content: `Invalid report: ${parsed.error.message}`, is_error: true });
          continue;
        }
        result.report = parsed.data.items;
        return result;
      }

      const decision = opts.gate.check(use.name, use.input);
      if (!decision.allowed) {
        result.blockedCalls += 1;
        log('blocked', `${use.name}(${JSON.stringify(use.input)}): ${decision.reason}`, 'warn');
        results.push({ type: 'tool_result', tool_use_id: use.id, content: `BLOCKED by policy: ${decision.reason}`, is_error: true });
        continue;
      }

      result.toolCalls += 1;
      const out = await opts.tools.call(use.name, use.input);
      log('tool', `${use.name}(${String(use.input.captureId ?? '')}) ${out.text.slice(0, 140)}`);
      results.push({ type: 'tool_result', tool_use_id: use.id, content: out.text, is_error: out.isError || undefined });
    }
    messages.push({ role: 'user', content: results });
  }
  throw new RoundBudgetExceeded(opts.maxTurns);
}
