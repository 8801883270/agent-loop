import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { OPERATOR_TOOLS } from '../mcp/server.js';
import { runAgentRound, RoundBudgetExceeded, TokenBudgetExceeded } from './agent.js';
import { ToolGate } from './gate.js';
import { log } from './logger.js';
import { LoopMemory } from './memory.js';
import { AnthropicModel } from './models/anthropic.js';
import { OfflineRunbookModel } from './models/offline.js';
import { verifyRound } from './verifier.js';
import type { ModelClient, ToolDef, ToolExecutor, VerifiedItem } from './types.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface LoopConfig {
  maxRounds: number;
  maxMutationsPerRound: number;
  maxTurnsPerRound: number;
  noProgressLimit: number;
  /** Hard cap on model tokens for the whole run: the loop's spending limit. */
  maxTokensPerRun: number;
}

export const DEFAULT_CONFIG: LoopConfig = { maxRounds: 5, maxMutationsPerRound: 10, maxTurnsPerRound: 8, noProgressLimit: 2, maxTokensPerRun: 200_000 };

export type StopReason = 'queue_clear' | 'max_rounds' | 'no_progress' | 'token_budget';

export interface LoopSummary {
  stopReason: StopReason;
  rounds: number;
  history: VerifiedItem[][];
  tokensUsed: number;
}

export class McpToolExecutor implements ToolExecutor {
  constructor(private readonly client: Client) {}

  async call(name: string, args: Record<string, unknown>) {
    const res = await this.client.callTool({ name, arguments: args });
    const blocks = Array.isArray(res.content) ? res.content : [];
    const text = blocks.map((b: { type: string; text?: string }) => (b.type === 'text' ? b.text ?? '' : '')).join('\n');
    return { text, isError: res.isError === true };
  }

  async modelToolDefs(): Promise<ToolDef[]> {
    const { tools } = await this.client.listTools();
    return tools
      .filter((t) => !OPERATOR_TOOLS.has(t.name))
      .map((t) => ({ name: t.name, description: t.description ?? '', input_schema: t.inputSchema as Record<string, unknown> }));
  }
}

async function json<T>(tools: ToolExecutor, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await tools.call(name, args);
  if (res.isError) throw new Error(`${name} failed: ${res.text}`);
  return JSON.parse(res.text) as T;
}

export async function buildSystemPrompt(): Promise<string> {
  const [spec, skill] = await Promise.all([
    readFile(join(ROOT, 'spec', 'stuck-captures.spec.md'), 'utf8'),
    readFile(join(ROOT, 'skills', 'capture-triage', 'SKILL.md'), 'utf8'),
  ]);
  return [
    'You are the capture recovery agent for Track3D. You run inside an automated loop with no human watching each step.',
    'Follow the spec exactly. Use the skill as your runbook. Gather evidence with tools before acting.',
    'Call independent read tools in parallel. Finish every round by calling submit_round_report once.',
    'Some tool calls may come back BLOCKED by policy; treat that as a hard rule and choose another valid action.',
    '\n<spec>\n' + spec + '\n</spec>',
    '\n<skill>\n' + skill + '\n</skill>',
  ].join('\n');
}

type Snapshot = string;

async function snapshot(tools: ToolExecutor): Promise<Snapshot> {
  const stuck = await json<Array<{ id: string; status: string }>>(tools, 'list_stuck_captures');
  return stuck.map((s) => `${s.id}:${s.status}`).sort().join('|');
}

export async function runLoop(deps: {
  model: ModelClient;
  tools: McpToolExecutor | (ToolExecutor & { modelToolDefs(): Promise<ToolDef[]> });
  memory: LoopMemory;
  config?: Partial<LoopConfig>;
}): Promise<LoopSummary> {
  const cfg = { ...DEFAULT_CONFIG, ...deps.config };
  const system = await buildSystemPrompt();
  const toolDefs = await deps.tools.modelToolDefs();
  const history: VerifiedItem[][] = [];
  let unchangedRounds = 0;
  let tokensUsed = 0;

  log('round', `Loop starting with ${deps.model.label}; ${toolDefs.length} MCP tools; budget ${cfg.maxMutationsPerRound} actions/round, ${cfg.maxRounds} rounds, ${cfg.maxTokensPerRun} tokens`);

  for (let round = 1; round <= cfg.maxRounds; round++) {
    log('trigger', `Round ${round}: checking for captures stuck > 8h`);
    const stuck = await json<Array<{ id: string; project: string; status: string; hoursSinceUpdate: number }>>(deps.tools, 'list_stuck_captures');

    if (stuck.length === 0) {
      log('stop', 'Queue clear: no stuck captures remain');
      return { stopReason: 'queue_clear', rounds: round - 1, history, tokensUsed };
    }

    const ids = stuck.map((s) => s.id);
    const before = await snapshot(deps.tools);
    const gate = new ToolGate(deps.memory, new Set(ids), cfg.maxMutationsPerRound);
    const prompt = [
      `Round ${round}. Stuck captures:`,
      JSON.stringify(stuck),
      '',
      'History from earlier rounds (your memory):',
      deps.memory.briefing(ids),
      '',
      `Mutation budget this round: ${cfg.maxMutationsPerRound}.`,
    ].join('\n');

    let report: Awaited<ReturnType<typeof runAgentRound>>['report'] = [];
    try {
      const res = await runAgentRound({
        model: deps.model, tools: deps.tools, toolDefs, gate, system, prompt,
        maxTurns: cfg.maxTurnsPerRound, maxTokens: cfg.maxTokensPerRun - tokensUsed,
      });
      report = res.report;
      tokensUsed += res.tokens.input + res.tokens.output;
      log('round', `Agent done: ${res.toolCalls} tool calls, ${res.blockedCalls} blocked, ${gate.mutationsUsed} mutations, ${tokensUsed}/${cfg.maxTokensPerRun} tokens used`);
    } catch (err) {
      if (err instanceof TokenBudgetExceeded) {
        tokensUsed += err.used;
        await escalateRemainder(deps.tools, `token budget of ${cfg.maxTokensPerRun} exhausted`);
        return { stopReason: 'token_budget', rounds: round, history, tokensUsed };
      }
      if (!(err instanceof RoundBudgetExceeded)) throw err;
      log('stop', err.message, 'warn');
    }

    // Real time passes between act and verify: workers run, uploads move.
    await deps.tools.call('sim_advance_time', {});

    const verified = await verifyRound(ids, report, deps.tools);
    history.push(verified);
    for (const v of verified) {
      log(v.verdict === 'verified' ? 'verify' : 'reject', `${v.captureId}: claimed ${v.claimed ?? 'nothing'} → ${v.verdict.toUpperCase()} (${v.detail})`, v.verdict === 'verified' ? 'info' : 'warn');
      deps.memory.record(round, v, report.find((r) => r.captureId === v.captureId));
    }
    await deps.memory.save();
    log('memory', deps.memory.briefing(ids).split('\n').length + ' capture histories updated');

    const after = await snapshot(deps.tools);
    unchangedRounds = before === after ? unchangedRounds + 1 : 0;
    if (unchangedRounds >= cfg.noProgressLimit) {
      await escalateRemainder(deps.tools, `no state change in ${unchangedRounds} consecutive rounds`);
      return { stopReason: 'no_progress', rounds: round, history, tokensUsed };
    }
  }

  await escalateRemainder(deps.tools, `round limit of ${cfg.maxRounds} reached`);
  return { stopReason: 'max_rounds', rounds: cfg.maxRounds, history, tokensUsed };
}

/** The fail-safe: when the loop gives up, nothing is silently dropped. */
async function escalateRemainder(tools: ToolExecutor, why: string): Promise<void> {
  const left = await json<Array<{ id: string }>>(tools, 'list_stuck_captures');
  for (const { id } of left) {
    await tools.call('escalate_capture', { captureId: id, note: `${id}: loop stopped (${why}) before resolving this capture. Needs a human.` });
  }
  log('stop', `Stopped: ${why}; escalated ${left.length} remaining`, 'warn');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const offline = args.includes('--offline');
  const model: ModelClient = offline ? new OfflineRunbookModel() : new AnthropicModel(process.env.LOOP_MODEL ?? 'claude-sonnet-5-5');

  const client = new Client({ name: 'loop-runner', version: '0.1.0' });
  await client.connect(new StdioClientTransport({ command: 'npx', args: ['tsx', join(ROOT, 'src', 'mcp', 'stdio.ts')], cwd: ROOT }));
  const tools = new McpToolExecutor(client);

  try {
    const memoryPath = join(ROOT, '.loop', 'memory.json');
    const memory = args.includes('--resume') ? await LoopMemory.load(memoryPath) : LoopMemory.fresh(memoryPath);
    const summary = await runLoop({ model, tools, memory });
    const slack = await json<Array<{ captureId: string; text: string }>>(tools, 'sim_slack_outbox');

    process.stdout.write(`\n━━ Loop finished: ${summary.stopReason} after ${summary.rounds} round(s) ━━\n`);
    process.stdout.write(`Slack #capture-alerts (${slack.length}):\n`);
    for (const m of slack) process.stdout.write(`  • ${m.text}\n`);
  } finally {
    await client.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err: unknown) => {
    log('stop', err instanceof Error ? err.message : String(err), 'error');
    process.exitCode = 1;
  });
}
