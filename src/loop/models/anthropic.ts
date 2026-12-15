import Anthropic from '@anthropic-ai/sdk';
import type { AssistantBlock, ModelClient, ModelResponse, ToolDef, Turn } from '../types.js';

export class AnthropicModel implements ModelClient {
  private readonly client: Anthropic;

  constructor(readonly model: string, apiKey: string | undefined = process.env.ANTHROPIC_API_KEY) {
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set. Use --offline to run the scripted fallback.');
    this.client = new Anthropic({ apiKey });
  }

  get label(): string {
    return this.model;
  }

  async create(req: { system: string; tools: ToolDef[]; messages: Turn[] }): Promise<ModelResponse> {
    const res = await this.client.messages.create({
      model: this.model,
      max_tokens: 4096,
      system: req.system,
      // reason: our Turn/ToolDef shapes are a strict subset of the SDK's wider unions
      tools: req.tools as unknown as Anthropic.MessageCreateParamsNonStreaming['tools'],
      messages: req.messages as unknown as Anthropic.MessageCreateParamsNonStreaming['messages'],
    });
    const content: AssistantBlock[] = [];
    for (const b of res.content) {
      if (b.type === 'text') content.push({ type: 'text', text: b.text });
      if (b.type === 'tool_use') content.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input as Record<string, unknown> });
    }
    return {
      content,
      stopReason: res.stop_reason,
      usage: { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens },
    };
  }
}
