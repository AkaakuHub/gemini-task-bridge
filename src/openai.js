// OpenAI-compatible endpoint for OpenCode. Bound to 127.0.0.1 only.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { BridgeError } from './broker.js';

// Both models keep one OpenCode session on one Tasks session and send deltas.
// swarm only asks that Tasks to use its own swarm for the turn.
// title is answered here without Gemini, for OpenCode's small_model (session titles).
export const MODELS = [{ id: 'task' }, { id: 'swarm' }, { id: 'title' }];

function modelId(model) {
  return String(model ?? '').split('/').at(-1);
}

// A short title from the last user message, so title requests never take a Tasks session.
export function localTitle(messages) {
  const user = [...(messages ?? [])].reverse().find((m) => m.role === 'user');
  let text = user?.content;
  if (Array.isArray(text)) text = text.filter((p) => p.type === 'text').map((p) => p.text).join(' ');
  text = String(text ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return 'New session';
  return text.length > 50 ? text.slice(0, 50).trimEnd() + '…' : text;
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
}

function toOpenAiToolCalls(calls) {
  return calls.map((c, index) => ({
    index,
    id: c.id,
    type: 'function',
    function: { name: c.name, arguments: c.arguments },
  }));
}

export function startOpenAiHttp(broker, { host = '127.0.0.1', port = 8790, keepaliveMs = 15_000, log = () => {} } = {}) {
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    try {
      if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
        sendJson(res, 200, {
          object: 'list',
          data: MODELS.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: 'gemini-task-bridge' })),
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/admin/release') {
        sendJson(res, 200, broker.release(url.searchParams.get('worker') ?? ''));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/admin/state') {
        sendJson(res, 200, broker.state());
        return;
      }
      if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
        await handleChat(req, res);
        return;
      }
      sendJson(res, 404, { error: { message: 'not found' } });
    } catch (e) {
      const status = e instanceof BridgeError ? e.status : 500;
      if (!res.headersSent) sendJson(res, status, { error: { message: e.message, code: e.code ?? 'internal' } });
      else res.end();
    }
  });

  async function handleChat(req, res) {
    let body = '';
    for await (const chunk of req) body += chunk;
    let reqBody;
    try {
      reqBody = JSON.parse(body);
    } catch {
      throw new BridgeError('bad_request', 'invalid JSON');
    }
    const mid = modelId(reqBody.model);
    const mode = mid.includes('swarm') ? 'swarm' : 'task';
    const { promise, cancel } =
      mid === 'title'
        ? { promise: Promise.resolve({ content: localTitle(reqBody.messages), tool_calls: [], finish_reason: 'stop' }), cancel: () => {} }
        : broker.submitRequest({ swarm: mode === 'swarm', messages: reqBody.messages, tools: reqBody.tools });
    const id = 'chatcmpl-' + randomUUID().slice(0, 12);
    const created = Math.floor(Date.now() / 1000);
    const model = reqBody.model ?? mode;
    let finished = false;
    res.on('close', () => {
      if (!finished) cancel();
    });

    if (reqBody.stream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': waiting for Gemini\n\n');
      const ka = setInterval(() => res.write(': waiting\n\n'), keepaliveMs);
      const chunk = (delta, finish_reason = null) =>
        res.write(
          'data: ' +
            JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason }] }) +
            '\n\n',
        );
      try {
        const r = await promise;
        chunk({ role: 'assistant', content: r.content || '' });
        if (r.tool_calls.length) chunk({ tool_calls: toOpenAiToolCalls(r.tool_calls) });
        chunk({}, r.finish_reason);
        res.write('data: [DONE]\n\n');
      } catch (e) {
        res.write('data: ' + JSON.stringify({ error: { message: e.message, code: e.code ?? 'internal' } }) + '\n\n');
      } finally {
        finished = true;
        clearInterval(ka);
        res.end();
      }
      return;
    }

    try {
      const r = await promise;
      finished = true;
      const message = { role: 'assistant', content: r.content || null };
      if (r.tool_calls.length) message.tool_calls = toOpenAiToolCalls(r.tool_calls).map(({ index, ...rest }) => rest);
      sendJson(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [{ index: 0, message, finish_reason: r.finish_reason }],
      });
    } catch (e) {
      finished = true;
      throw e;
    }
  }

  srv.requestTimeout = 0;
  srv.headersTimeout = 60_000;
  return new Promise((resolve) => srv.listen(port, host, () => resolve(srv)));
}
