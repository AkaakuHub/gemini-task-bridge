// Normalize OpenAI chat messages and compute chained prefix hashes.
import { createHash } from 'node:crypto';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = canonical(value[k]);
    return out;
  }
  return value;
}

export function stableStringify(value) {
  return JSON.stringify(canonical(value));
}

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === 'string') return p;
        if (p && p.type === 'text') return p.text ?? '';
        if (p && p.type === 'image_url') return '[image]';
        return '';
      })
      .join('');
  }
  return String(content);
}

function normArgs(args) {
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

// Keep only what matters for the conversation, in a stable shape.
export function normalizeMessage(m) {
  const role = m.role === 'developer' ? 'system' : m.role;
  const out = { role, content: textOf(m.content).trim() };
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
function hashView(m) {
  const v = { role: m.role, content: m.content };
  if (m.tool_calls) v.tool_calls = m.tool_calls.map(({ name, arguments: a }) => ({ name, arguments: a }));
  return v;
}

// h[i] = sha256(h[i-1] + json(msg[i])). h[i] identifies messages 0..i.
export function chainHashes(messages) {
  const hashes = [];
  let prev = '';
  for (const m of messages) {
    prev = sha256(prev + stableStringify(hashView(m)));
    hashes.push(prev);
  }
  return hashes;
}

// Split an OpenAI request's messages into one system text and the rest.
export function splitSystem(rawMessages) {
  const system = [];
  const convo = [];
  for (const raw of rawMessages ?? []) {
    const m = normalizeMessage(raw);
    if (m.role === 'system') system.push(m.content);
    else convo.push(m);
  }
  return { system: system.join('\n\n'), convo };
}
