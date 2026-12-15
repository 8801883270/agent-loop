export type Outcome = 'requeued' | 'escalated' | 'waiting';

export interface ReportItem {
  captureId: string;
  outcome: Outcome;
  rootCause: string;
  evidence: string;
}

export type Verdict = 'verified' | 'failed' | 'missing';

export interface VerifiedItem {
  captureId: string;
  claimed: Outcome | null;
  verdict: Verdict;
  detail: string;
}

/** Minimal tool-use message shapes, compatible with the Anthropic Messages API. */
export type TextBlock = { type: 'text'; text: string };
export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
export type ToolResultBlock = { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
export type AssistantBlock = TextBlock | ToolUseBlock;

export type Turn =
  | { role: 'user'; content: Array<TextBlock | ToolResultBlock> }
  | { role: 'assistant'; content: AssistantBlock[] };

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ModelResponse {
  content: AssistantBlock[];
  stopReason: string | null;
  usage: { inputTokens: number; outputTokens: number };
}

export interface ModelClient {
  readonly label: string;
  create(req: { system: string; tools: ToolDef[]; messages: Turn[] }): Promise<ModelResponse>;
}

/** Anything that can execute a named tool: the MCP client in production, a fake in tests. */
export interface ToolExecutor {
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}
