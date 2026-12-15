import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Outcome, Verdict, VerifiedItem, ReportItem } from './types.js';

export type CaptureState = 'open' | 'fixed' | 'escalated' | 'do_not_retry';

interface Attempt {
  round: number;
  outcome: Outcome | null;
  rootCause: string;
  verdict: Verdict;
}

interface CaptureMemory {
  state: CaptureState;
  failedRequeues: number;
  attempts: Attempt[];
}

interface MemoryFile {
  version: 1;
  captures: Record<string, CaptureMemory>;
}

export const MAX_REQUEUES = 2;

/**
 * The loop's notebook. It survives between rounds and between process restarts,
 * which is what stops the agent from retrying a fix that already failed.
 */
export class LoopMemory {
  private constructor(private readonly path: string | null, private data: MemoryFile) {}

  static inMemory(): LoopMemory {
    return new LoopMemory(null, { version: 1, captures: {} });
  }

  /** Starts empty but persists to disk, so the notebook can be inspected after a run. */
  static fresh(path: string): LoopMemory {
    return new LoopMemory(path, { version: 1, captures: {} });
  }

  static async load(path: string): Promise<LoopMemory> {
    try {
      const raw = JSON.parse(await readFile(path, 'utf8')) as MemoryFile;
      if (raw.version !== 1) throw new Error(`Unsupported memory version ${String(raw.version)}`);
      return new LoopMemory(path, raw);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new LoopMemory(path, { version: 1, captures: {} });
      throw err;
    }
  }

  async save(): Promise<void> {
    if (!this.path) return;
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, JSON.stringify(this.data, null, 2));
  }

  private entry(id: string): CaptureMemory {
    this.data.captures[id] ??= { state: 'open', failedRequeues: 0, attempts: [] };
    return this.data.captures[id];
  }

  state(id: string): CaptureState {
    return this.data.captures[id]?.state ?? 'open';
  }

  /** Hard policy, enforced in code rather than trusted to the prompt. */
  canRequeue(id: string): { ok: true } | { ok: false; reason: string } {
    const m = this.data.captures[id];
    if (!m) return { ok: true };
    if (m.state === 'do_not_retry') return { ok: false, reason: `${id} is marked do-not-retry` };
    if (m.failedRequeues >= MAX_REQUEUES) return { ok: false, reason: `${id} already failed ${m.failedRequeues} requeues` };
    return { ok: true };
  }

  record(round: number, item: VerifiedItem, report: ReportItem | undefined): void {
    const m = this.entry(item.captureId);
    m.attempts.push({ round, outcome: item.claimed, rootCause: report?.rootCause ?? '', verdict: item.verdict });

    if (item.claimed === 'requeued' && item.verdict === 'verified') m.state = 'fixed';
    if (item.claimed === 'escalated' && item.verdict === 'verified') m.state = 'escalated';
    if (item.claimed === 'requeued' && item.verdict === 'failed') {
      m.failedRequeues += 1;
      if (m.failedRequeues >= MAX_REQUEUES) m.state = 'do_not_retry';
    }
  }

  /** What the agent reads at the start of a round: only history that matters for these captures. */
  briefing(ids: string[]): string {
    const lines = ids.flatMap((id) => {
      const m = this.data.captures[id];
      if (!m || m.attempts.length === 0) return [];
      const history = m.attempts
        .map((a) => `round ${a.round}: ${a.outcome ?? 'not reported'} → ${a.verdict}${a.rootCause ? ` (${a.rootCause})` : ''}`)
        .join('; ');
      return [`- ${id} [${m.state}, failed requeues: ${m.failedRequeues}]: ${history}`];
    });
    return lines.length ? lines.join('\n') : 'No prior history for these captures.';
  }
}
