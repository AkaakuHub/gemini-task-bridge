// OpenAI-compatible endpoint for OpenCode. Bound to 127.0.0.1 only.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { BridgeError } from './broker.js';
import { bridgeNote } from './hash.js';
import { toolNames } from './tools.js';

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

function header(req, name) {
  const v = req.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && s.trim() ? s.trim() : null;
}

function writeSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function toOpenAiToolCalls(calls) {
  return calls.map((c, index) => ({
    index,
    id: c.id,
    type: 'function',
    function: { name: c.name, arguments: c.arguments },
  }));
}

export function startOpenAiHttp(
  broker,
  { host = '127.0.0.1', port = 8790, keepaliveMs = 15_000, log = () => {}, events = null, getPrompt = null, getLastMinted = () => null, deviceName = '' } = {},
) {
  const resumeLine = (workerId) =>
    `Go on with the worker loop: call ${toolNames(deviceName).nextJob} with worker_id "${workerId}" now, and keep following the start prompt.`;

  function resolveLatestWorkerId() {
    const st = broker.state();
    if (st.waiting_for_new_tasks.length > 0) return st.waiting_for_new_tasks.at(-1);
    const live = st.workers.filter((w) => !w.stale).sort((a, b) => a.last_seen_s_ago - b.last_seen_s_ago);
    return live[0]?.id ?? getLastMinted() ?? null;
  }

  function buildSnapshot() {
    const st = broker.state();
    const laneById = new Map(st.lanes.map((l) => [l.id, l]));
    const latestId = resolveLatestWorkerId();
    return {
      ...st,
      waiting: st.waiting_for_new_tasks.map((id) => ({
        worker_id: id,
        prompt: getPrompt ? getPrompt(id) : '',
      })),
      active: st.workers
        .filter((w) => !w.stale)
        .map((w) => ({
          worker_id: w.id,
          busy: Boolean((w.lane && laneById.get(w.lane)?.busy) || w.waiting_jobs > 0),
        })),
      latest_worker_id: latestId,
      latest_prompt: latestId && getPrompt ? getPrompt(latestId) : null,
    };
  }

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
      if (req.method === 'GET' && url.pathname === '/admin/prompt') {
        const requested = url.searchParams.get('worker')?.trim();
        const workerId = requested || resolveLatestWorkerId();
        if (!workerId || !getPrompt) {
          sendJson(res, 404, { error: 'no_active_worker' });
          return;
        }
        sendJson(res, 200, { worker_id: workerId, prompt: getPrompt(workerId) });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/admin/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.flushHeaders?.();
        writeSse(res, 'state', buildSnapshot());

        const onBrokerEvent = (type, payload) => {
          const out =
            type === 'worker_minted' && getPrompt
              ? { ...payload, prompt: getPrompt(payload.worker_id) }
              : type === 'resume_needed'
                ? { ...payload, resume_line: resumeLine(payload.worker_id) }
                : payload;
          writeSse(res, type, out);
        };
        events?.on('event', onBrokerEvent);

        const ka = setInterval(() => res.write(': keepalive\n\n'), keepaliveMs);
        ka.unref?.();

        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          clearInterval(ka);
          events?.off('event', onBrokerEvent);
        };
        req.on('close', cleanup);
        res.on('error', cleanup);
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
    const { promise, cancel, workerId, waitingForNewTasks, resumeNeeded, resumeWorkerId } =
      mid === 'title'
        ? { promise: Promise.resolve({ content: localTitle(reqBody.messages), tool_calls: [], finish_reason: 'stop' }), cancel: () => {}, workerId: null, waitingForNewTasks: false, resumeNeeded: false }
        : broker.submitRequest({
            swarm: mode === 'swarm',
            messages: reqBody.messages,
            tools: reqBody.tools,
            sessionId: header(req, 'x-opencode-session-id'),
            parentSessionId: header(req, 'x-opencode-parent-session-id'),
          });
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
      if (waitingForNewTasks && workerId) {
        // Shown in OpenCode's reply. hash.js cuts this block out again, so it never reaches Gemini
        // and does not change the conversation's hashes.
        const prompt = getPrompt ? getPrompt(workerId) : '';
        chunk({
          role: 'assistant',
          content: bridgeNote(
            `新しい Tasks を開いて、下の開始プロンプトを貼ってください（worker_id: ${workerId}）。\n\n\`\`\`text\n${prompt}\n\`\`\``,
          ),
        });
      }
      if (!waitingForNewTasks && resumeNeeded && resumeWorkerId) {
        // The Tasks for this conversation stopped polling. Same block markers, so it is cut out the same way.
        chunk({
          role: 'assistant',
          content: bridgeNote(
            `この会話の Tasks が止まっています（worker_id: ${resumeWorkerId}）。その Tasks に次の1行を送ってください。Tasks を閉じていたら、新しい Tasks に開始プロンプトを貼り直せば同じ worker_id で続きます。\n\n\`\`\`text\n${resumeLine(resumeWorkerId)}\n\`\`\``,
          ),
        });
      }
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
