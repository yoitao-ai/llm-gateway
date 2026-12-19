// Anthropic-shaped upstream: builds /v1/messages requests, decodes its SSE.
import { UpstreamStreamError, type StreamDecoder, type UpstreamAdapter } from '../format.ts';
import type { SseMessage } from '../sse.ts';
import { BadRequest, type ChatRequest, type FinishReason, type StreamEvent } from '../types.ts';

const FINISH: Record<string, FinishReason> = { end_turn: 'stop', max_tokens: 'length', tool_use: 'tool_calls', stop_sequence: 'stop_sequence', pause_turn: 'stop', refusal: 'stop' };

function parseArgs(s: string): unknown {
  try {
    return JSON.parse(s === '' ? '{}' : s);
  } catch {
    throw new BadRequest('tool call arguments must be valid JSON to forward to an Anthropic-shaped upstream');
  }
}

function messages(req: ChatRequest): unknown[] {
  const out: { role: string; content: unknown[] }[] = [];
  for (const m of req.messages) {
    if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content, ...(m.isError ? { is_error: true } : {}) };
      const last = out.at(-1);
      // Consecutive tool results belong in one user turn.
      if (last?.role === 'user' && last.content.every((b) => (b as { type: string }).type === 'tool_result')) last.content.push(block);
      else out.push({ role: 'user', content: [block] });
    } else if (m.role === 'user') {
      out.push({ role: 'user', content: [{ type: 'text', text: m.content }] });
    } else {
      const content: unknown[] = m.content !== '' ? [{ type: 'text', text: m.content }] : [];
      for (const t of m.toolCalls ?? []) content.push({ type: 'tool_use', id: t.id, name: t.name, input: parseArgs(t.arguments) });
      out.push({ role: 'assistant', content });
    }
  }
  return out;
}

function toolChoice(req: ChatRequest): unknown {
  const tc = req.toolChoice;
  const parallel = req.parallelToolCalls === false ? { disable_parallel_tool_use: true } : {};
  if (tc === undefined) return req.parallelToolCalls === false && req.tools ? { type: 'auto', ...parallel } : undefined;
  if (tc === 'none') return { type: 'none' };
  if (tc === 'auto') return { type: 'auto', ...parallel };
  if (tc === 'required') return { type: 'any', ...parallel };
  return { type: 'tool', name: tc.name, ...parallel };
}

class AnthropicDecoder implements StreamDecoder {
  complete = false;
  private readonly toolIndex = new Map<number, number>();

  decode(msg: SseMessage): StreamEvent[] {
    const ev = JSON.parse(msg.data);
    switch (ev.type) {
      case 'message_start': {
        const u = ev.message?.usage ?? {};
        return [{ type: 'usage', usage: { inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 } }];
      }
      case 'content_block_start': {
        const b = ev.content_block;
        if (b?.type === 'tool_use') {
          const index = this.toolIndex.size;
          this.toolIndex.set(ev.index, index);
          return [{ type: 'tool_call_start', index, id: b.id, name: b.name }];
        }
        return b?.type === 'text' && b.text ? [{ type: 'text', text: b.text }] : [];
      }
      case 'content_block_delta': {
        const d = ev.delta;
        if (d?.type === 'text_delta' && d.text) return [{ type: 'text', text: d.text }];
        if (d?.type === 'input_json_delta' && d.partial_json) {
          const index = this.toolIndex.get(ev.index);
          return index === undefined ? [] : [{ type: 'tool_call_delta', index, arguments: d.partial_json }];
        }
        return [];
      }
      case 'message_delta': {
        const out: StreamEvent[] = [];
        if (ev.usage?.output_tokens !== undefined) out.push({ type: 'usage', usage: { outputTokens: ev.usage.output_tokens } });
        if (ev.delta?.stop_reason) {
          out.push({ type: 'finish', reason: FINISH[ev.delta.stop_reason] ?? 'stop', ...(ev.delta.stop_sequence ? { stopSequence: ev.delta.stop_sequence } : {}) });
        }
        return out;
      }
      case 'message_stop':
        this.complete = true;
        return [];
      case 'error':
        throw new UpstreamStreamError(ev.error?.message ?? 'upstream stream error');
      default:
        return []; // ping, content_block_stop
    }
  }
}

export const anthropicUpstream: UpstreamAdapter = {
  path: '/messages',
  headers: (apiKey) => ({ 'anthropic-version': '2023-06-01', ...(apiKey ? { 'x-api-key': apiKey } : {}) }),
  body(req, model) {
    const tc = toolChoice(req);
    return {
      model,
      messages: messages(req),
      max_tokens: req.maxTokens,
      stream: true,
      ...(req.system ? { system: req.system } : {}),
      ...(req.stop ? { stop_sequences: req.stop } : {}),
      ...(req.tools ? { tools: req.tools.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), input_schema: t.parameters })) } : {}),
      ...(tc !== undefined ? { tool_choice: tc } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.topP !== undefined ? { top_p: req.topP } : {}),
    };
  },
  decoder: () => new AnthropicDecoder(),
};
