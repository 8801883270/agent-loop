import { REPORT_TOOL } from '../agent.js';
import type { AssistantBlock, ModelClient, ModelResponse, ReportItem, ToolUseBlock, Turn } from '../types.js';

/**
 * A scripted stand-in for the model that follows the capture-triage skill as fixed rules.
 * Used for tests and as a demo fallback when there is no network. It is deliberately
 * NOT intelligent: it is the "cron job with if-statements" the talk contrasts against.
 */
export class OfflineRunbookModel implements ModelClient {
  readonly label = 'offline-runbook (scripted, no LLM)';
  private nextId = 0;
  private pending: ReportItem[] = [];

  private use(name: string, captureId: string, extra: Record<string, unknown> = {}): ToolUseBlock {
    this.nextId += 1;
    return { type: 'tool_use', id: `toolu_offline_${this.nextId}`, name, input: { captureId, ...extra } };
  }

  async create(req: { messages: Turn[] }): Promise<ModelResponse> {
    const assistantTurns = req.messages.filter((m) => m.role === 'assistant').length;
    const content = assistantTurns === 0 ? this.investigate(req.messages)
      : assistantTurns === 1 ? this.act(req.messages)
      : this.report();
    return { content, stopReason: 'tool_use', usage: { inputTokens: 0, outputTokens: 0 } };
  }

  private prompt(messages: Turn[]): string {
    const first = messages[0];
    const block = first?.content[0];
    return block && block.type === 'text' ? block.text : '';
  }

  private investigate(messages: Turn[]): AssistantBlock[] {
    const ids = [...this.prompt(messages).matchAll(/"id":"(CAP-\d+)"/g)].map((m) => m[1] as string);
    return [
      { type: 'text', text: `Investigating ${ids.length} stuck captures with the triage runbook.` },
      ...ids.flatMap((id) => ['get_capture', 'get_upload_progress', 'check_s3_object', 'check_dlq'].map((t) => this.use(t, id))),
    ];
  }

  private act(messages: Turn[]): AssistantBlock[] {
    const calls = messages[1]?.role === 'assistant' ? messages[1].content.filter((b) => b.type === 'tool_use') : [];
    const results = messages[2]?.role === 'user' ? messages[2].content : [];
    const facts = new Map<string, Record<string, Record<string, unknown>>>();
    for (const r of results) {
      if (r.type !== 'tool_result') continue;
      const call = calls.find((c) => c.id === r.tool_use_id);
      if (!call) continue;
      const id = String(call.input.captureId);
      const entry = facts.get(id) ?? {};
      entry[call.name] = JSON.parse(r.content) as Record<string, unknown>;
      facts.set(id, entry);
    }

    const priorFailures = new Map(
      [...this.prompt(messages).matchAll(/- (CAP-\d+) \[[a-z_]+, failed requeues: (\d+)\]/g)].map((m) => [m[1] as string, Number(m[2])]),
    );

    this.pending = [];
    const actions: AssistantBlock[] = [];
    for (const [id, f] of facts) {
      const cap = f.get_capture ?? {};
      const prog = f.get_upload_progress ?? {};
      const s3 = f.check_s3_object ?? {};
      const dlq = f.check_dlq ?? {};
      const reason = typeof dlq.reason === 'string' ? dlq.reason : '';

      if (Number(prog.bytesPerHourRecent) > 0) {
        this.pending.push({ captureId: id, outcome: 'waiting', rootCause: 'Upload is slow but alive', evidence: `${String(prog.percent)}% uploaded, still moving` });
      } else if (!s3.exists && Number(cap.deviceLastSeenHours) > 24) {
        const note = `${id}: mobile client never resumed background upload. S3 file missing, device last seen ${String(cap.deviceLastSeenHours)}h ago. Ask site team to reopen the app.`;
        actions.push(this.use('escalate_capture', id, { note }));
        this.pending.push({ captureId: id, outcome: 'escalated', rootCause: 'Mobile upload never resumed', evidence: note });
      } else if (/corrupt|invalid/.test(reason) || ((priorFailures.get(id) ?? 0) >= 1 && dlq.present)) {
        const note = `${id}: processing keeps failing (${reason || 'repeat failure'}). File is in S3; requeue will not help. Needs re-capture.`;
        actions.push(this.use('escalate_capture', id, { note }));
        this.pending.push({ captureId: id, outcome: 'escalated', rootCause: `Unrecoverable processing failure: ${reason}`, evidence: note });
      } else if (s3.exists && (dlq.present || cap.status === 'uploaded')) {
        actions.push(this.use('requeue_capture', id));
        this.pending.push({
          captureId: id, outcome: 'requeued',
          rootCause: dlq.present ? `Worker failed (${reason})` : 'Enqueue was lost after upload',
          evidence: `S3 file present; DLQ ${dlq.present ? `has message (${reason})` : 'empty'}; status ${String(cap.status)}`,
        });
      } else {
        const note = `${id}: no known failure pattern matched. Status ${String(cap.status)}, S3 exists ${String(s3.exists)}.`;
        actions.push(this.use('escalate_capture', id, { note }));
        this.pending.push({ captureId: id, outcome: 'escalated', rootCause: 'Unknown pattern', evidence: note });
      }
    }
    return actions.length ? actions : this.report();
  }

  private report(): AssistantBlock[] {
    this.nextId += 1;
    return [{ type: 'tool_use', id: `toolu_offline_${this.nextId}`, name: REPORT_TOOL, input: { items: this.pending } }];
  }
}
