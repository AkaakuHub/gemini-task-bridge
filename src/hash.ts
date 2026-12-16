// Normalize OpenAI chat messages and compute chained prefix hashes.
import { createHash } from 'node:crypto';
import type { ChatMessageJson, ToolCallJson } from './gen/gemini_task_bridge/v1/job_pb.ts';

// A message as OpenAI-compatible clients send it.
export interface RawToolCall {
  id?: string;
  type?: string;
  name?: string;
  arguments?: unknown;
  function?: { name?: string; arguments?: unknown };
}

export interface RawMessage {
  role: string;
  content?: unknown;
  tool_calls?: RawToolCall[];
  tool_call_id?: string;
}

// A message after normalizeMessage: what the bridge keeps and sends to Tasks (ChatMessage in job.proto).
export type ToolCall = ToolCallJson & { arguments: string };

export type ChatMessage = Omit<ChatMessageJson, 'tool_calls'> & {
  role: string;
  content: string;
  tool_calls?: ToolCall[];
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).toSorted()) out[k] = canonical((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(canonical(value));
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function textOf(content: unknown): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p: unknown) => {
        if (typeof p === 'string') return p;
        const part = p as { type?: string; text?: string } | null;
        if (part && part.type === 'text') return part.text ?? '';
        if (part && part.type === 'image_url') return '[image]';
        return '';
      })
      .join('');
  }
  return String(content);
}

function normArgs(args: unknown): string {
  if (args == null || args === '') return '{}';
  if (typeof args === 'string') {
    try {
      return stableStringify(JSON.parse(args));
    } catch {
      return args;
    }
  }
  return stableStringify(args);
}

// The bridge writes the start prompt into the first reply so it shows in OpenCode.
// It is the bridge's own text, so it is cut out again before hashing and before Gemini sees it.
export const NOTE_BEGIN = '--- gemini-task-bridge: start prompt ---';
export const NOTE_END = '--- gemini-task-bridge: end ---';
const NOTE_RE = /-{3} gemini-task-bridge: start prompt -{3}[\s\S]*?-{3} gemini-task-bridge: end -{3}\n*/g;

export function bridgeNote(text: string): string {
  return `${NOTE_BEGIN}\n${text}\n${NOTE_END}\n\n`;
}

export function stripBridgeNotes(text: string): string {
  return text.includes(NOTE_BEGIN) ? text.replace(NOTE_RE, '') : text;
}

// Keep only what matters for the conversation, in a stable shape.
export function normalizeMessage(m: RawMessage): ChatMessage {
  const role = m.role === 'developer' ? 'system' : m.role;
  const raw = textOf(m.content);
  const out: ChatMessage = { role, content: (role === 'assistant' ? stripBridgeNotes(raw) : raw).trim() };
  if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
    out.tool_calls = m.tool_calls.map((tc) => ({
      id: tc.id,
      name: tc.function?.name ?? tc.name,
      arguments: normArgs(tc.function?.arguments ?? tc.arguments),
    }));
  }
  if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
  return out;
}

// Call ids are left out of the hash: clients may rename them, and the
// position of a tool result already ties it to its call.
// For the model's own turns only the tool names count: the client may store and send back the
// text or the arguments in another form (trimmed, defaults filled in, paths made absolute), and
// a mismatch there would resend the whole conversation for nothing. User and tool messages count in full.
function hashView(m: ChatMessage): object {
  if (m.role === 'assistant') return { role: m.role, tools: (m.tool_calls ?? []).map((c) => c.name) };
  return { role: m.role, content: m.content };
}

// h[i] = sha256(h[i-1] + json(msg[i])). h[i] identifies messages 0..i.
export function chainHashes(messages: ChatMessage[]): string[] {
  const hashes: string[] = [];
  let prev = '';
  for (const m of messages) {
    prev = sha256(prev + stableStringify(hashView(m)));
    hashes.push(prev);
  }
  return hashes;
}

// Split an OpenAI request's messages into one system text and the rest.
export function splitSystem(rawMessages: RawMessage[] | null | undefined): { system: string; convo: ChatMessage[] } {
  const system: string[] = [];
  const convo: ChatMessage[] = [];
  for (const raw of rawMessages ?? []) {
    const m = normalizeMessage(raw);
    if (m.role === 'system') system.push(m.content);
    else if (m.role === 'assistant' && !m.content && !m.tool_calls) continue; // e.g. only the bridge's note
    else convo.push(m);
  }
  return { system: system.join('\n\n'), convo };
}
