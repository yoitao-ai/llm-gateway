// Anthropic-shaped client entrypoint: /v1/messages.
import type { ClientFormat, StreamEncoder } from '../format.ts';
import { sseFrame } from '../sse.ts';
import {
  BadRequest, type ChatRequest, type Completion, type FinishReason, type Message,
  type StreamEvent, type ToolChoice, type ToolDef, type Usage,
} from '../types.ts';
import { asArray, asObject, asString, optNumber, rejectUnknown } from '../validate.ts';

const ALLOWED = new Set([
  'model', 'messages', 'system', 'max_tokens', 'stop_sequences', 'stream',
  'tools', 'tool_choice', 'temperature', 'top_p', 'metadata',
]);

export const STOP_REASON: Record<FinishReason, string> = {
  stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', stop_sequence: 'stop_sequence',
};

function blockText(b: Record<string, unknown>, where: string): string {
  if (b.type !== 'text') throw new BadRequest(`${where}: content block type '${String(b.type)}' is not supported here`);
  return asString(b.text, `${where}.text`);
}

function textContent(content: unknown, where: string): string {
  if (typeof content === 'string') return content;
  return asArray(content, where).map((b, i) => blockText(asObject(b, `${where}[${i}]`), `${where}[${i}]`)).join('');
}

function parseMessages(raw: unknown): Message[] {
  const out: Message[] = [];
  asArray(raw, 'messages').forEach((m, i) => {
    const where = `messages[${i}]`;
    const msg = asObject(m, where);
    if (msg.role !== 'user' && msg.role !== 'assistant') throw new BadRequest(`${where}.role must be 'user' or 'assistant'`);
    if (typeof msg.content === 'string') {
      out.push({ role: msg.role, content: msg.content });
      return;
    }
    let text = '';
    const toolCalls: { id: string; name: string; arguments: string }[] = [];
    asArray(msg.content, `${where}.content`).forEach((b, j) => {
      const bw = `${where}.content[${j}]`;
      const block = asObject(b, bw);
      if (block.type === 'text') text += asString(block.text, `${bw}.text`);
      else if (block.type === 'tool_use' && msg.role === 'assistant') {
        toolCalls.push({ id: asString(block.id, `${bw}.id`), name: asString(block.name, `${bw}.name`), arguments: JSON.stringify(block.input ?? {}) });
      } else if (block.type === 'tool_result' && msg.role === 'user') {
        out.push({
          role: 'tool', toolCallId: asString(block.tool_use_id, `${bw}.tool_use_id`),
          content: block.content === undefined ? '' : textContent(block.content, `${bw}.content`),
          ...(block.is_error === true ? { isError: true } : {}),
        });
      } else throw new BadRequest(`${bw}: content block type '${String(block.type)}' is not supported`);
    });
    if (msg.role === 'assistant') out.push({ role: 'assistant', content: text, ...(toolCalls.length ? { toolCalls } : {}) });
    else if (text !== '') out.push({ role: 'user', content: text });
  });
  return out;
}

function parseTools(raw: unknown): ToolDef[] {
  return asArray(raw, 'tools').map((t, i) => {
    const tool = asObject(t, `tools[${i}]`);
    if (tool.type !== undefined && tool.type !== 'custom') throw new BadRequest(`tools[${i}]: server tools are not supported`);
    return {
      name: asString(tool.name, `tools[${i}].name`),
      ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
      parameters: asObject(tool.input_schema, `tools[${i}].input_schema`),
    };
  });
}

function parseToolChoice(raw: unknown): { toolChoice: ToolChoice; parallelToolCalls?: boolean } {
  const tc = asObject(raw, 'tool_choice');
  const parallel = tc.disable_parallel_tool_use === true ? { parallelToolCalls: false } : {};
  switch (tc.type) {
    case 'auto': return { toolChoice: 'auto', ...parallel };
    case 'none': return { toolChoice: 'none' };
    case 'any': return { toolChoice: 'required', ...parallel };
    case 'tool': return { toolChoice: { name: asString(tc.name, 'tool_choice.name') }, ...parallel };
    default: throw new BadRequest(`tool_choice.type '${String(tc.type)}' is not supported`);
  }
}

class AnthropicStreamEncoder implements StreamEncoder {
  private started = false;
  private openBlock: { index: number; kind: 'text' | 'tool' } | undefined;
  private nextBlock = 0;
  private readonly toolBlocks = new Map<number, number>();
  private usage: Usage = { inputTokens: 0, outputTokens: 0 };
  private finish: { reason: FinishReason; stopSequence?: string } = { reason: 'stop' };
  private readonly req: ChatRequest;
  private readonly id: string;
  constructor(req: ChatRequest, id: string) {
    this.req = req;
    this.id = id;
  }

  private start(): string {
    if (this.started) return '';
    this.started = true;
    return sseFrame({
      type: 'message_start',
      message: {
        id: this.id, type: 'message', role: 'assistant', model: this.req.model, content: [],
        stop_reason: null, stop_sequence: null,
        usage: { input_tokens: this.usage.inputTokens, output_tokens: 0 },
      },
    }, 'message_start');
  }

  private close(): string {
    if (!this.openBlock) return '';
    const out = sseFrame({ type: 'content_block_stop', index: this.openBlock.index }, 'content_block_stop');
    this.openBlock = undefined;
    return out;
  }

  private open(kind: 'text' | 'tool', block: Record<string, unknown>): string {
    const index = this.nextBlock++;
    const out = this.close() + sseFrame({ type: 'content_block_start', index, content_block: block }, 'content_block_start');
    this.openBlock = { index, kind };
    return out;
  }

  event(ev: StreamEvent): string {
    switch (ev.type) {
      case 'text': {
        let out = this.start();
        if (this.openBlock?.kind !== 'text') out += this.open('text', { type: 'text', text: '' });
        return out + sseFrame({ type: 'content_block_delta', index: this.openBlock!.index, delta: { type: 'text_delta', text: ev.text } }, 'content_block_delta');
      }
      case 'tool_call_start': {
        const out = this.start() + this.open('tool', { type: 'tool_use', id: ev.id, name: ev.name, input: {} });
        this.toolBlocks.set(ev.index, this.openBlock!.index);
        return out;
      }
      case 'tool_call_delta': {
        // ponytail: assumes upstreams finish one tool call before starting the next
        // (both supported upstream protocols do); interleaved deltas keep their block index.
        const index = this.toolBlocks.get(ev.index);
        if (index === undefined) return '';
        return sseFrame({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: ev.arguments } }, 'content_block_delta');
      }
      case 'usage':
        Object.assign(this.usage, ev.usage);
        return '';
      case 'finish':
        this.finish = ev.stopSequence ? { reason: ev.reason, stopSequence: ev.stopSequence } : { reason: ev.reason };
        return '';
    }
  }

  end(): string {
    return this.start() + this.close()
      + sseFrame({
        type: 'message_delta',
        delta: { stop_reason: STOP_REASON[this.finish.reason], stop_sequence: this.finish.stopSequence ?? null },
        usage: { input_tokens: this.usage.inputTokens, output_tokens: this.usage.outputTokens },
      }, 'message_delta')
      + sseFrame({ type: 'message_stop' }, 'message_stop');
  }

  error(message: string): string {
    return sseFrame({ type: 'error', error: { type: 'api_error', message } }, 'error');
  }
}

export const anthropicFormat: ClientFormat = {
  name: 'anthropic',

  parse(raw): ChatRequest {
    const body = asObject(raw, 'body');
    rejectUnknown(body, ALLOWED);
    const maxTokens = optNumber(body.max_tokens, 'max_tokens');
    if (maxTokens === undefined) throw new BadRequest('max_tokens is required');
    const system = body.system === undefined ? undefined : textContent(body.system, 'system');
    const stop = body.stop_sequences === undefined ? undefined : asArray(body.stop_sequences, 'stop_sequences').map((s) => asString(s, 'stop_sequences[]'));
    const temperature = optNumber(body.temperature, 'temperature');
    const topP = optNumber(body.top_p, 'top_p');
    return {
      model: asString(body.model, 'model'),
      messages: parseMessages(body.messages),
      maxTokens,
      stream: body.stream === true,
      ...(system ? { system } : {}),
      ...(stop?.length ? { stop } : {}),
      ...(body.tools !== undefined ? { tools: parseTools(body.tools) } : {}),
      ...(body.tool_choice !== undefined ? parseToolChoice(body.tool_choice) : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(topP !== undefined ? { topP } : {}),
    };
  },

  streamEncoder: (req, id) => new AnthropicStreamEncoder(req, id),

  completionBody(req, c: Completion, id) {
    const content: unknown[] = [];
    if (c.text !== '') content.push({ type: 'text', text: c.text });
    for (const t of c.toolCalls) content.push({ type: 'tool_use', id: t.id, name: t.name, input: safeJson(t.arguments) });
    return {
      id, type: 'message', role: 'assistant', model: req.model, content,
      stop_reason: STOP_REASON[c.finishReason], stop_sequence: c.stopSequence ?? null,
      usage: { input_tokens: c.usage.inputTokens, output_tokens: c.usage.outputTokens },
    };
  },

  errorBody: (_status, type, message) => ({ type: 'error', error: { type, message } }),
};

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s === '' ? '{}' : s);
  } catch {
    return { _raw: s };
  }
}
