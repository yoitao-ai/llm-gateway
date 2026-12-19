// OpenAI-shaped client entrypoint: /v1/chat/completions.
import type { ClientFormat, StreamEncoder } from '../format.ts';
import { sseFrame } from '../sse.ts';
import {
  BadRequest, type ChatRequest, type Completion, type FinishReason, type Message,
  type StreamEvent, type ToolChoice, type ToolDef, type Usage,
} from '../types.ts';
import { asArray, asObject, asString, optNumber, rejectUnknown } from '../validate.ts';

const ALLOWED = new Set([
  'model', 'messages', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens',
  'stop', 'tools', 'tool_choice', 'parallel_tool_calls', 'temperature', 'top_p', 'n', 'user',
]);

function textOf(content: unknown, where: string): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  return asArray(content, where).map((part, i) => {
    const p = asObject(part, `${where}[${i}]`);
    if (p.type !== 'text') throw new BadRequest(`${where}[${i}]: content part type '${String(p.type)}' is not supported (text only)`);
    return asString(p.text, `${where}[${i}].text`);
  }).join('');
}

function parseMessages(raw: unknown): { system?: string; messages: Message[] } {
  const system: string[] = [];
  const messages: Message[] = [];
  asArray(raw, 'messages').forEach((m, i) => {
    const msg = asObject(m, `messages[${i}]`);
    const where = `messages[${i}]`;
    switch (msg.role) {
      case 'system':
      case 'developer':
        system.push(textOf(msg.content, `${where}.content`));
        break;
      case 'user':
        messages.push({ role: 'user', content: textOf(msg.content, `${where}.content`) });
        break;
      case 'assistant': {
        const toolCalls = msg.tool_calls === undefined ? undefined
          : asArray(msg.tool_calls, `${where}.tool_calls`).map((tc, j) => {
            const t = asObject(tc, `${where}.tool_calls[${j}]`);
            const fn = asObject(t.function, `${where}.tool_calls[${j}].function`);
            return { id: asString(t.id, 'id'), name: asString(fn.name, 'name'), arguments: asString(fn.arguments, 'arguments') };
          });
        messages.push({ role: 'assistant', content: textOf(msg.content, `${where}.content`), ...(toolCalls ? { toolCalls } : {}) });
        break;
      }
      case 'tool':
        messages.push({ role: 'tool', toolCallId: asString(msg.tool_call_id, `${where}.tool_call_id`), content: textOf(msg.content, `${where}.content`) });
        break;
      default:
        throw new BadRequest(`${where}.role '${String(msg.role)}' is not supported`);
    }
  });
  return { ...(system.length ? { system: system.join('\n\n') } : {}), messages };
}

function parseTools(raw: unknown): ToolDef[] {
  return asArray(raw, 'tools').map((t, i) => {
    const tool = asObject(t, `tools[${i}]`);
    if (tool.type !== 'function') throw new BadRequest(`tools[${i}].type must be 'function'`);
    const fn = asObject(tool.function, `tools[${i}].function`);
    return {
      name: asString(fn.name, `tools[${i}].function.name`),
      ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
      parameters: fn.parameters === undefined ? { type: 'object', properties: {} } : asObject(fn.parameters, 'parameters'),
    };
  });
}

function parseToolChoice(raw: unknown): ToolChoice {
  if (raw === 'auto' || raw === 'none' || raw === 'required') return raw;
  const fn = asObject(asObject(raw, 'tool_choice').function, 'tool_choice.function');
  return { name: asString(fn.name, 'tool_choice.function.name') };
}

const FINISH: Record<FinishReason, string> = { stop: 'stop', stop_sequence: 'stop', length: 'length', tool_calls: 'tool_calls' };

function usageBody(u: Usage) {
  return { prompt_tokens: u.inputTokens, completion_tokens: u.outputTokens, total_tokens: u.inputTokens + u.outputTokens };
}

class OpenAIStreamEncoder implements StreamEncoder {
  private started = false;
  private usage: Usage = { inputTokens: 0, outputTokens: 0 };
  private readonly created = Math.floor(Date.now() / 1000);
  private readonly req: ChatRequest;
  private readonly id: string;
  constructor(req: ChatRequest, id: string) {
    this.req = req;
    this.id = id;
  }

  private chunk(delta: Record<string, unknown>, finish: string | null = null): string {
    return sseFrame({ id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.req.model, choices: [{ index: 0, delta, finish_reason: finish }] });
  }

  private start(): string {
    if (this.started) return '';
    this.started = true;
    return this.chunk({ role: 'assistant', content: '' });
  }

  event(ev: StreamEvent): string {
    switch (ev.type) {
      case 'text':
        return this.start() + this.chunk({ content: ev.text });
      case 'tool_call_start':
        return this.start() + this.chunk({ tool_calls: [{ index: ev.index, id: ev.id, type: 'function', function: { name: ev.name, arguments: '' } }] });
      case 'tool_call_delta':
        return this.start() + this.chunk({ tool_calls: [{ index: ev.index, function: { arguments: ev.arguments } }] });
      case 'usage':
        Object.assign(this.usage, ev.usage);
        return '';
      case 'finish':
        return this.start() + this.chunk({}, FINISH[ev.reason]);
    }
  }

  end(): string {
    const usage = this.req.includeUsage
      ? sseFrame({ id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.req.model, choices: [], usage: usageBody(this.usage) })
      : '';
    return usage + sseFrame('[DONE]');
  }

  error(message: string): string {
    return sseFrame({ error: { message, type: 'upstream_error' } });
  }
}

export const openaiFormat: ClientFormat = {
  name: 'openai',

  parse(raw, defaultMaxTokens): ChatRequest {
    const body = asObject(raw, 'body');
    rejectUnknown(body, ALLOWED);
    if (body.n !== undefined && body.n !== 1) throw new BadRequest('n > 1 is not supported');
    const maxTokens = optNumber(body.max_completion_tokens, 'max_completion_tokens') ?? optNumber(body.max_tokens, 'max_tokens') ?? defaultMaxTokens;
    const stop = body.stop === undefined || body.stop === null ? undefined
      : typeof body.stop === 'string' ? [body.stop] : asArray(body.stop, 'stop').map((s) => asString(s, 'stop[]'));
    const temperature = optNumber(body.temperature, 'temperature');
    const topP = optNumber(body.top_p, 'top_p');
    const streamOptions = body.stream_options === undefined ? {} : asObject(body.stream_options, 'stream_options');
    return {
      model: asString(body.model, 'model'),
      ...parseMessages(body.messages),
      maxTokens,
      stream: body.stream === true,
      includeUsage: streamOptions.include_usage === true,
      ...(stop ? { stop } : {}),
      ...(body.tools !== undefined ? { tools: parseTools(body.tools) } : {}),
      ...(body.tool_choice !== undefined ? { toolChoice: parseToolChoice(body.tool_choice) } : {}),
      ...(typeof body.parallel_tool_calls === 'boolean' ? { parallelToolCalls: body.parallel_tool_calls } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(topP !== undefined ? { topP } : {}),
    };
  },

  streamEncoder: (req, id) => new OpenAIStreamEncoder(req, id),

  completionBody(req, c: Completion, id) {
    const message: Record<string, unknown> = { role: 'assistant', content: c.text === '' && c.toolCalls.length ? null : c.text };
    if (c.toolCalls.length) {
      message.tool_calls = c.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.arguments } }));
    }
    return {
      id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: req.model,
      choices: [{ index: 0, message, finish_reason: FINISH[c.finishReason] }],
      usage: usageBody(c.usage),
    };
  },

  errorBody: (_status, type, message) => ({ error: { message, type, code: type } }),
};
