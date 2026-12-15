import type { ReportItem, ToolExecutor, VerifiedItem } from './types.js';

async function readJson<T>(tools: ToolExecutor, name: string, captureId: string): Promise<T> {
  const res = await tools.call(name, { captureId });
  if (res.isError) throw new Error(`${name}(${captureId}) failed: ${res.text}`);
  return JSON.parse(res.text) as T;
}

/**
 * Checks the world, not the agent's word. The agent never grades its own homework:
 * a claim only counts once the system state independently confirms it.
 */
export async function verifyRound(
  stuckIds: string[],
  report: ReportItem[],
  tools: ToolExecutor,
): Promise<VerifiedItem[]> {
  const byId = new Map(report.map((r) => [r.captureId, r]));
  const results: VerifiedItem[] = [];

  for (const id of stuckIds) {
    const item = byId.get(id);
    if (!item) {
      results.push({ captureId: id, claimed: null, verdict: 'missing', detail: 'not in round report' });
      continue;
    }
    const capture = await readJson<{ status: string; escalated: boolean }>(tools, 'get_capture', id);

    switch (item.outcome) {
      case 'requeued': {
        const ok = capture.status === 'completed';
        results.push({ captureId: id, claimed: 'requeued', verdict: ok ? 'verified' : 'failed', detail: `status is ${capture.status}` });
        break;
      }
      case 'escalated': {
        results.push({
          captureId: id, claimed: 'escalated', verdict: capture.escalated ? 'verified' : 'failed',
          detail: capture.escalated ? 'escalation posted' : 'claimed escalation but nothing was posted',
        });
        break;
      }
      case 'waiting': {
        const progress = await readJson<{ bytesMovedLastHour: number | null }>(tools, 'get_upload_progress', id);
        const alive = capture.status === 'completed' || (progress.bytesMovedLastHour ?? 0) > 0;
        results.push({
          captureId: id, claimed: 'waiting', verdict: alive ? 'verified' : 'failed',
          detail: capture.status === 'completed' ? 'upload finished' : `moved ${progress.bytesMovedLastHour ?? 0} bytes`,
        });
        break;
      }
    }
  }
  return results;
}
