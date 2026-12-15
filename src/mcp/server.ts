import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { World } from '../sim/world.js';

/** Tools that change the world. The loop's budget guard counts and gates these. */
export const MUTATING_TOOLS = new Set(['requeue_capture', 'escalate_capture']);

/** Operator-only tools: available to the loop runner, never offered to the model. */
export const OPERATOR_TOOLS = new Set(['sim_advance_time', 'sim_slack_outbox']);

const captureId = z.string().regex(/^CAP-\d+$/, 'expected an id like CAP-101');

function json(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }], isError: true };
}

function safe<A>(fn: (args: A) => unknown) {
  return async (args: A) => {
    try {
      return json(fn(args));
    } catch (err) {
      return errorResult(err);
    }
  };
}

export function createCaptureOpsServer(world: World = new World()): McpServer {
  const server = new McpServer({ name: 'capture-ops', version: '0.1.0' });

  server.registerTool('list_stuck_captures', {
    description: 'List captures not completed within 8 hours of their last update and not yet escalated.',
    inputSchema: {},
  }, safe(() => world.listStuck()));

  server.registerTool('get_capture', {
    description: 'Read a capture record: status, hours since update, requeue count, device last seen.',
    inputSchema: { captureId },
  }, safe(({ captureId: id }: { captureId: string }) => world.getCapture(id)));

  server.registerTool('get_upload_progress', {
    description: 'Upload bytes so far, recent upload rate, and bytes moved in the last hour (null if unknown).',
    inputSchema: { captureId },
  }, safe(({ captureId: id }: { captureId: string }) => world.getUploadProgress(id)));

  server.registerTool('check_s3_object', {
    description: 'Check whether the capture source file exists in S3.',
    inputSchema: { captureId },
  }, safe(({ captureId: id }: { captureId: string }) => world.checkS3(id)));

  server.registerTool('check_dlq', {
    description: 'Check the processing dead-letter queue for a message for this capture, with failure reason.',
    inputSchema: { captureId },
  }, safe(({ captureId: id }: { captureId: string }) => world.checkDlq(id)));

  server.registerTool('requeue_capture', {
    description: 'Re-send the capture to the processing queue. Only valid when the source file is in S3.',
    inputSchema: { captureId },
  }, safe(({ captureId: id }: { captureId: string }) => world.requeue(id)));

  server.registerTool('escalate_capture', {
    description: 'Post an escalation to #capture-alerts on Slack and stop the loop retrying this capture.',
    inputSchema: { captureId, note: z.string().min(20).max(1000) },
  }, safe(({ captureId: id, note }: { captureId: string; note: string }) => world.escalate(id, note)));

  server.registerTool('sim_advance_time', {
    description: 'Operator only: advance the simulation one hour.',
    inputSchema: {},
  }, safe(() => { world.advance(); return { advanced: true }; }));

  server.registerTool('sim_slack_outbox', {
    description: 'Operator only: messages posted to Slack so far.',
    inputSchema: {},
  }, safe(() => world.slackOutbox));

  return server;
}
