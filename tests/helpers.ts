import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCaptureOpsServer } from '../src/mcp/server.js';
import { McpToolExecutor } from '../src/loop/runner.js';
import { World } from '../src/sim/world.js';
import type { ModelClient, ModelResponse, AssistantBlock } from '../src/loop/types.js';

export async function connectedTools(world = new World()) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createCaptureOpsServer(world).connect(serverSide);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
  return { tools: new McpToolExecutor(client), world, close: () => client.close() };
}

/** Replays fixed responses in order, for testing the loop's reaction to model behaviour. */
export class ScriptedModel implements ModelClient {
  readonly label = 'scripted';
  constructor(private readonly turns: AssistantBlock[][]) {}
  async create(): Promise<ModelResponse> {
    const content = this.turns.shift() ?? [];
    return { content, stopReason: 'tool_use', usage: { inputTokens: 0, outputTokens: 0 } };
  }
}
