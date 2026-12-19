// OpenAI-shaped upstream: builds chat.completions requests, decodes its SSE.
import { UpstreamStreamError, type StreamDecoder, type UpstreamAdapter } from '../format.ts';
import type { SseMessage } from '../sse.ts';
import type { ChatRequest, FinishReason, StreamEvent } from '../types.ts';

const FINISH: Record<string, FinishReason> = { stop: 'stop', length: 'length', tool_calls: 'tool_calls', function_call: 'tool_calls', content_filter: 'stop' };

function toolChoice(tc: ChatRequest['toolChoice']): unknown {
  if (tc === undefined || typeof tc === 'string') return tc;
  return { type: 'function', function: { name: tc.name } };
}

function messages(req: ChatRequest): unknown[] {
  const out: unknown[] = req.system ? [{ role: 'system', content: req.system }] : [];
  for (const m of req.messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
    else {
      out.push({
        role: 'assistant',
        content: m.content === '' && m.toolCalls?.length ? null : m.content,
        ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.arguments } })) } : {}),
      });
    }
  }
  return out;
}

class OpenAIDecoder implements StreamDecoder {
  complete = false;

  decode(msg: SseMessage): StreamEvent[] {
    if (msg.data === '[DONE]') {
      this.complete = true;
      return [];
    }
    const chunk = JSON.parse(msg.data);
    if (chunk.error) throw new UpstreamStreamError(chunk.error.message ?? 'upstream stream error');
    const out: StreamEvent[] = [];
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;
    if (typeof delta?.content === 'string' && delta.content !== '') out.push({ type: 'text', text: delta.content });
    for (const tc of delta?.tool_calls ?? []) {
      if (tc.id) out.push({ type: 'tool_call_start', index: tc.index, id: tc.id, name: tc.function?.name ?? '' });
      if (tc.function?.arguments) out.push({ type: 'tool_call_delta', index: tc.index, arguments: tc.function.arguments });
    }
    if (chunk.usage) out.push({ type: 'usage', usage: { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens } });
    if (choice?.finish_reason) out.push({ type: 'finish', reason: FINISH[choice.finish_reason] ?? 'stop' });
    return out;
  }
}

export const openaiUpstream: UpstreamAdapter = {
  path: '/chat/completions',
  headers: (apiKey): Record<string, string> => (apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  body: (req, model) => ({
    model,
    messages: messages(req),
    max_tokens: req.maxTokens,
    stream: true,
    stream_options: { include_usage: true },
    ...(req.stop ? { stop: req.stop } : {}),
    ...(req.tools ? { tools: req.tools.map((t) => ({ type: 'function', function: t })) } : {}),
    ...(req.toolChoice !== undefined ? { tool_choice: toolChoice(req.toolChoice) } : {}),
    ...(req.parallelToolCalls !== undefined && req.tools ? { parallel_tool_calls: req.parallelToolCalls } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.topP !== undefined ? { top_p: req.topP } : {}),
  }),
  decoder: () => new OpenAIDecoder(),
};
