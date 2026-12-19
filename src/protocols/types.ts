// Canonical request and stream event model. Both client entrypoints parse into
// ChatRequest, both upstream adapters decode into StreamEvent, so every
// entrypoint can talk to every upstream protocol through this one shape.

export type Protocol = 'openai' | 'anthropic';

export interface ToolDef {
  name: string;
  description?: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export type ToolChoice = 'auto' | 'none' | 'required' | { name: string };

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // raw JSON text
}

export type Message =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string; isError?: boolean };

export interface ChatRequest {
  model: string;
  system?: string;
  messages: Message[];
  maxTokens: number;
  stop?: string[];
  tools?: ToolDef[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  temperature?: number;
  topP?: number;
  stream: boolean;
  /** OpenAI clients only get a usage chunk when they ask for it. */
  includeUsage?: boolean;
}

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'stop_sequence';

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | { type: 'tool_call_delta'; index: number; arguments: string }
  | { type: 'usage'; usage: Partial<Usage> }
  | { type: 'finish'; reason: FinishReason; stopSequence?: string };

/** Content events commit the response: after one is sent, no fallback. */
export function isContent(ev: StreamEvent): boolean {
  return ev.type === 'text' || ev.type === 'tool_call_start' || ev.type === 'tool_call_delta';
}

/** Non-streaming responses are built by folding the same event stream. */
export interface Completion {
  text: string;
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  stopSequence?: string;
  usage: Usage;
}

export function newCompletion(): Completion {
  return { text: '', toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0 } };
}

export function foldEvent(c: Completion, ev: StreamEvent): void {
  switch (ev.type) {
    case 'text':
      c.text += ev.text;
      break;
    case 'tool_call_start':
      c.toolCalls[ev.index] = { id: ev.id, name: ev.name, arguments: '' };
      break;
    case 'tool_call_delta': {
      const call = c.toolCalls[ev.index];
      if (call) call.arguments += ev.arguments;
      break;
    }
    case 'usage':
      if (ev.usage.inputTokens !== undefined) c.usage.inputTokens = ev.usage.inputTokens;
      if (ev.usage.outputTokens !== undefined) c.usage.outputTokens = ev.usage.outputTokens;
      break;
    case 'finish':
      c.finishReason = ev.reason;
      if (ev.stopSequence) c.stopSequence = ev.stopSequence;
      break;
  }
}

/** Thrown by request parsers; becomes a 400 in the client's error shape. */
export class BadRequest extends Error {}
