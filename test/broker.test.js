import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Broker } from '../src/broker.js';

const tools = [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }];
const sys = { role: 'system', content: 'You are OpenCode.' };

// Worker ids are issued in order, W1 for the first conversation, W2 for the second, ...
function mk(opts = {}) {
  let n = 0;
  return new Broker({ maxWaitS: 1, mintWorker: () => `W${++n}`, ...opts });
}

test('first request is full, next is a delta on the same worker', async () => {
  const b = mk();
  const m1 = [sys, { role: 'user', content: 'hello' }];
  const r1 = b.submitRequest({ messages: m1, tools });
  const j1 = await b.nextJob('W1', 1);
  assert.equal(j1.status, 'job');
  assert.equal(j1.mode, 'full');
  assert.equal(j1.client_system, 'You are OpenCode.');
  b.submitResult({ job_id: j1.job_id, tool_calls: [{ name: 'bash', arguments: { command: 'ls' } }] });
  const out1 = await r1.promise;
  assert.equal(out1.finish_reason, 'tool_calls');
  const call = out1.tool_calls[0];

  // OpenCode sends back the assistant turn (args re-serialised with spaces) plus the tool result.
  const m2 = [
    ...m1,
    { role: 'assistant', content: null, tool_calls: [{ id: call.id, type: 'function', function: { name: 'bash', arguments: '{ "command": "ls" }' } }] },
    { role: 'tool', tool_call_id: call.id, content: 'a.txt' },
  ];
  const r2 = b.submitRequest({ messages: m2, tools });
  const j2 = await b.nextJob('W1', 1);
  assert.equal(j2.mode, 'delta');
  assert.equal(j2.messages_delta.length, 1);
  assert.equal(j2.messages_delta[0].role, 'tool');
  assert.equal(j2.tools, undefined, 'unchanged tools are not resent');
  b.submitResult({ job_id: j2.job_id, content: 'done' });
  assert.equal((await r2.promise).content, 'done');
});


test('next_job is repeatable and submit is idempotent', async () => {
  const b = mk();
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'q' }], tools });
  const a = await b.nextJob('W1', 1);
  const again = await b.nextJob('W1', 1);
  assert.equal(a.job_id, again.job_id);
  assert.deepEqual(b.submitResult({ job_id: a.job_id, content: 'x' }), { accepted: true });
  assert.deepEqual(b.submitResult({ job_id: a.job_id, content: 'x' }), { accepted: true, duplicate: true });
  await r.promise;
});

test('unknown tool names are refused so Gemini can fix them', async () => {
  const b = mk();
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'q' }], tools });
  const j = await b.nextJob('W1', 1);
  assert.throws(() => b.submitResult({ job_id: j.job_id, tool_calls: [{ name: 'rm_all', arguments: {} }] }), /unknown_tool|not in this job/);
  b.submitResult({ job_id: j.job_id, content: 'fine' });
  await r.promise;
});


test('idle workers get a growing retry interval, then stop', async () => {
  let t = 1_000_000;
  const b = mk({ now: () => t, idleStopMs: 30 * 60_000 });
  assert.equal((await b.nextJob('W1', 0)).retry_after_s, 0);
  t += 6 * 60_000;
  assert.equal((await b.nextJob('W1', 0)).retry_after_s, 30);
  t += 30 * 60_000;
  assert.equal((await b.nextJob('W1', 0)).status, 'stop');
});

test('a job times out and the client gets an error', async () => {
  const b = mk({ jobTimeoutMs: 50 });
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'q' }], tools });
  await assert.rejects(r.promise, /did not answer/);
});


test('large payloads are split into parts', async () => {
  const b = mk({ chunkChars: 100 });
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'x'.repeat(450) }], tools });
  const first = await b.nextJob('W1', 1);
  assert.ok(first.parts > 1);
  let json = first.payload_json_part;
  for (let p = 1; p < first.parts; p++) json += b.getChunk(first.job_id, p).payload_json_part;
  assert.equal(JSON.parse(json).messages[0].content.length, 450);
  b.submitResult({ job_id: first.job_id, content: 'ok' });
  await r.promise;
});

test('a long-poll wakes up when a job arrives', async () => {
  const b = mk({ maxWaitS: 5 });
  const waiting = b.nextJob('W1', 5);
  await new Promise((res) => setTimeout(res, 50));
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'q' }], tools });
  const j = await waiting;
  assert.equal(j.status, 'job');
  b.submitResult({ job_id: j.job_id, content: 'ok' });
  await r.promise;
});

async function turn(b, worker, messages, content, opts = {}) {
  const r = b.submitRequest({ messages, tools, ...opts });
  const j = await b.nextJob(worker, 1);
  b.submitResult({ job_id: j.job_id, content });
  await r.promise;
  return j;
}

test('an undo or edit later in the conversation resends in full to the same worker', async () => {
  const b = mk();
  const u1 = { role: 'user', content: 'hello' };
  await turn(b, 'W1', [sys, u1], 'hi');
  const a1 = { role: 'assistant', content: 'hi' };
  await turn(b, 'W1', [sys, u1, a1, { role: 'user', content: 'x' }], 'y');
  // Undo the last turn and ask something else.
  const r = b.submitRequest({ messages: [sys, u1, a1, { role: 'user', content: 'z' }], tools });
  assert.deepEqual(b.state().waiting_for_new_tasks, []); // no new Tasks is asked for
  const j = await b.nextJob('W1', 1);
  assert.equal(j.mode, 'full');
  assert.equal(j.messages.length, 3);
  b.submitResult({ job_id: j.job_id, content: 'ok' });
  await r.promise;
  assert.equal(b.state().lanes.length, 1);
});

test('swarm only adds a flag; the conversation stays on one worker with deltas', async () => {
  const b = mk();
  const u1 = { role: 'user', content: 'big job' };
  const j1 = await turn(b, 'W1', [sys, u1], 'planned', { swarm: true });
  assert.equal(j1.use_swarm, true);
  const m2 = [sys, u1, { role: 'assistant', content: 'planned' }, { role: 'user', content: 'go' }];
  const r = b.submitRequest({ messages: m2, tools, swarm: true });
  const j2 = await b.nextJob('W1', 1);
  assert.equal(j2.mode, 'delta');
  assert.equal(j2.use_swarm, true);
  b.submitResult({ job_id: j2.job_id, content: 'done' });
  await r.promise;
  const r3 = b.submitRequest({ messages: [...m2, { role: 'assistant', content: 'done' }, { role: 'user', content: 'small fix' }], tools });
  const j3 = await b.nextJob('W1', 1);
  assert.equal(j3.mode, 'delta');
  assert.equal(j3.use_swarm, undefined);
  b.submitResult({ job_id: j3.job_id, content: 'k' });
  await r3.promise;
});

test('every new conversation gets its own new Tasks, even when an old one is idle', async () => {
  const b = mk();
  await turn(b, 'W1', [sys, { role: 'user', content: 'A' }], 'a');
  const rB = b.submitRequest({ messages: [sys, { role: 'user', content: 'B' }], tools });
  assert.equal((await b.nextJob('W1', 0)).status, 'idle'); // W1 keeps conversation A only
  assert.deepEqual(b.state().waiting_for_new_tasks, ['W2']);
  const jB = await b.nextJob('W2', 1); // the user pasted W2's prompt into a new Tasks
  assert.equal(jB.mode, 'full');
  b.submitResult({ job_id: jB.job_id, content: 'b' });
  await rB.promise;
  assert.equal(b.state().lanes.length, 2);
  assert.deepEqual(b.state().waiting_for_new_tasks, []);
});

test('release moves a conversation to a new Tasks', async () => {
  const b = mk();
  const u = { role: 'user', content: 'A' };
  await turn(b, 'W1', [sys, u], 'a');
  assert.deepEqual(b.release('W1'), { released: true });
  const r = b.submitRequest({ messages: [sys, u, { role: 'assistant', content: 'a' }, { role: 'user', content: 'B' }], tools });
  assert.equal((await b.nextJob('W1', 0)).status, 'idle');
  const j = await b.nextJob('W2', 1);
  assert.equal(j.mode, 'full');
  b.submitResult({ job_id: j.job_id, content: 'b' });
  await r.promise;
});

test('a paused worker keeps its conversation; the job waits for it', async () => {
  let t = 0;
  const b = mk({ now: () => t, workerStaleMs: 1000 });
  const u = { role: 'user', content: 'A' };
  await turn(b, 'W1', [sys, u], 'a');
  t += 5000; // W1 has gone quiet; W2 is around
  await b.nextJob('W2', 0);
  const r = b.submitRequest({ messages: [sys, u, { role: 'assistant', content: 'a' }, { role: 'user', content: 'more' }], tools });
  assert.equal((await b.nextJob('W2', 0)).status, 'idle');
  const j = await b.nextJob('W1', 1); // the user resumes the same Tasks
  assert.equal(j.mode, 'delta');
  b.submitResult({ job_id: j.job_id, content: 'ok' });
  await r.promise;
});

test('after a cancel the next request goes in full to the same worker', async () => {
  const b = mk();
  const u = { role: 'user', content: 'A' };
  await turn(b, 'W1', [sys, u], 'a');
  const m2 = [sys, u, { role: 'assistant', content: 'a' }, { role: 'user', content: 'long one' }];
  const r = b.submitRequest({ messages: m2, tools });
  const j = await b.nextJob('W1', 1);
  r.cancel();
  await assert.rejects(r.promise, /client went away/);
  assert.equal(b.submitResult({ job_id: j.job_id, content: 'late' }).accepted, false);
  const r2 = b.submitRequest({ messages: m2, tools });
  const j2 = await b.nextJob('W1', 1);
  assert.equal(j2.mode, 'full');
  b.submitResult({ job_id: j2.job_id, content: 'ok' });
  await r2.promise;
});


test('ids not issued by the bridge are refused, and the issued one gets the job', async () => {
  const known = new Set();
  const shown = [];
  let n = 0;
  const b = mk({
    isKnownWorker: (id) => known.has(id),
    mintWorker: () => {
      const id = `uuid-${++n}`;
      known.add(id);
      shown.push(id);
      return id;
    },
  });
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'A' }], tools });
  assert.deepEqual(shown, ['uuid-1']);
  await assert.rejects(b.nextJob('W9', 0), /not registered/);
  const j = await b.nextJob('uuid-1', 1);
  assert.equal(j.mode, 'full');
  b.submitResult({ job_id: j.job_id, content: 'a' });
  await r.promise;
  const r2 = b.submitRequest({ messages: [sys, { role: 'user', content: 'A' }, { role: 'assistant', content: 'a' }, { role: 'user', content: 'B' }], tools });
  const j2 = await b.nextJob('uuid-1', 1);
  assert.equal(j2.mode, 'delta');
  b.submitResult({ job_id: j2.job_id, content: 'b' });
  await r2.promise;
  assert.deepEqual(shown, ['uuid-1']); // the same conversation never asks for another Tasks
});

test('if OpenCode gives up before the prompt is pasted, the retry gets a new id', async () => {
  const b = mk();
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'A' }], tools });
  r.cancel();
  await assert.rejects(r.promise, /client went away/);
  assert.deepEqual(b.state().waiting_for_new_tasks, []);
  const r2 = b.submitRequest({ messages: [sys, { role: 'user', content: 'A' }], tools });
  assert.deepEqual(b.state().waiting_for_new_tasks, ['W2']);
  const j = await b.nextJob('W2', 1);
  b.submitResult({ job_id: j.job_id, content: 'a' });
  await r2.promise;
});

test('reuseIdle=true reuses a live idle worker without minting and sends mode=full', async () => {
  let t = 1_000;
  const events = [];
  const b = mk({
    reuseIdle: true,
    now: () => t,
    workerStaleMs: 60_000,
    onEvent: (type, data) => events.push({ type, ...data }),
  });

  await turn(b, 'W1', [sys, { role: 'user', content: 'A' }], 'a');
  const waiting = b.nextJob('W1', 1);

  t += 500;
  const rB = b.submitRequest({ messages: [sys, { role: 'user', content: 'B' }], tools });
  const jB = await waiting;
  assert.equal(jB.mode, 'full');
  assert.deepEqual(b.state().waiting_for_new_tasks, []);
  assert.equal(events.filter((e) => e.type === 'worker_minted').length, 1);
  b.submitResult({ job_id: jB.job_id, content: 'b' });
  await rB.promise;
  assert.equal(b.state().lanes.length, 1);
});

test('reuseIdle=true skips stale workers and mints a fresh one', async () => {
  let t = 1_000;
  const b = mk({ reuseIdle: true, now: () => t, workerStaleMs: 5_000 });
  await turn(b, 'W1', [sys, { role: 'user', content: 'A' }], 'a');
  t += 6_000;
  const rB = b.submitRequest({ messages: [sys, { role: 'user', content: 'B' }], tools });
  assert.deepEqual(b.state().waiting_for_new_tasks, ['W2']);
  const jB = await b.nextJob('W2', 1);
  b.submitResult({ job_id: jB.job_id, content: 'b' });
  await rB.promise;
});

test('onEvent emits lifecycle events in order', async () => {
  const events = [];
  const b = mk({ onEvent: (type, data) => events.push({ type, ...data }) });
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'hi' }], tools });
  const j = await b.nextJob('W1', 1);
  b.submitResult({ job_id: j.job_id, content: 'hello' });
  await r.promise;
  b.release('W1');
  assert.deepEqual(
    events.map((e) => e.type),
    ['worker_minted', 'job_queued', 'worker_joined', 'job_done', 'worker_released'],
  );
});

test('an OpenCode sub-agent session goes to its parent Tasks, in full and marked, without a new id', async () => {
  const b = mk({ reuseIdle: true });
  const m1 = [sys, { role: 'user', content: 'hello' }];
  const r1 = b.submitRequest({ messages: m1, tools, sessionId: 'ses_P' });
  const j1 = await b.nextJob('W1', 1);
  assert.equal(j1.mode, 'full');
  b.submitResult({ job_id: j1.job_id, tool_calls: [{ name: 'bash', arguments: { command: 'task' } }] });
  const call = (await r1.promise).tool_calls[0];

  // OpenCode runs the task tool: a child session with the parent header.
  const c1 = [sys, { role: 'user', content: 'CHILD find x' }];
  const rc1 = b.submitRequest({ messages: c1, tools, sessionId: 'ses_C', parentSessionId: 'ses_P' });
  assert.equal(rc1.workerId, 'W1', 'same Tasks as the parent');
  assert.equal(rc1.waitingForNewTasks, false);
  const jc1 = await b.nextJob('W1', 1);
  assert.equal(jc1.mode, 'full');
  assert.equal(jc1.subagent.parent_conversation_id, j1.conversation_id);
  assert.notEqual(jc1.conversation_id, j1.conversation_id);
  b.submitResult({ job_id: jc1.job_id, tool_calls: [{ name: 'bash', arguments: { command: 'grep x' } }] });
  const ccall = (await rc1.promise).tool_calls[0];

  // A new session meanwhile must not take W1, which is busy with the sub-agent.
  const other = b.submitRequest({ messages: [sys, { role: 'user', content: 'unrelated' }], tools, sessionId: 'ses_O' });
  assert.equal(other.workerId, 'W2');

  // The child's next turn is full again, on W1.
  const c2 = [...c1, { role: 'assistant', content: '', tool_calls: [{ id: ccall.id, type: 'function', function: { name: 'bash', arguments: ccall.arguments } }] }, { role: 'tool', tool_call_id: ccall.id, content: 'x.js' }];
  const rc2 = b.submitRequest({ messages: c2, tools, sessionId: 'ses_C', parentSessionId: 'ses_P' });
  const jc2 = await b.nextJob('W1', 1);
  assert.equal(jc2.mode, 'full');
  assert.equal(jc2.conversation_id, jc1.conversation_id);
  assert.equal(jc2.messages.length, 3);
  b.submitResult({ job_id: jc2.job_id, content: 'found in x.js' });
  await rc2.promise;

  // The parent gets the task result and continues with a delta.
  const m2 = [...m1, { role: 'assistant', content: null, tool_calls: [{ id: call.id, type: 'function', function: { name: 'bash', arguments: call.arguments } }] }, { role: 'tool', tool_call_id: call.id, content: 'found in x.js' }];
  const r2 = b.submitRequest({ messages: m2, tools, sessionId: 'ses_P' });
  const j2 = await b.nextJob('W1', 1);
  assert.equal(j2.mode, 'delta');
  assert.equal(j2.conversation_id, j1.conversation_id);
  assert.equal(j2.subagent, undefined);
  b.submitResult({ job_id: j2.job_id, content: 'ok' });
  await r2.promise;
  other.promise.catch(() => {});
  b.cancel(other.jobId);
});

test('session ids keep two conversations with the same opening apart', async () => {
  const b = mk();
  const m = [sys, { role: 'user', content: 'hi' }];
  const ra = b.submitRequest({ messages: m, tools, sessionId: 'ses_A' });
  const ja = await b.nextJob('W1', 1);
  b.submitResult({ job_id: ja.job_id, content: 'hello' });
  await ra.promise;
  const next = [...m, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'more' }];
  const rb = b.submitRequest({ messages: next, tools, sessionId: 'ses_B' });
  assert.equal(rb.workerId, 'W2', 'another session never continues ses_A');
  const rc = b.submitRequest({ messages: next, tools, sessionId: 'ses_A' });
  assert.equal(rc.workerId, 'W1');
  const jc = await b.nextJob('W1', 1);
  assert.equal(jc.mode, 'delta');
  rb.promise.catch(() => {});
  b.cancel(rb.jobId);
  b.submitResult({ job_id: jc.job_id, content: 'x' });
  await rc.promise;
});

test('the start prompt the bridge put in a reply is cut out before hashing and before Gemini', async () => {
  const { bridgeNote } = await import('../src/hash.js');
  const b = mk();
  const m1 = [sys, { role: 'user', content: 'hello' }];
  const r1 = b.submitRequest({ messages: m1, tools, sessionId: 'ses_N' });
  const j1 = await b.nextJob('W1', 1);
  b.submitResult({ job_id: j1.job_id, content: 'answer' });
  await r1.promise;
  // OpenCode sends back what it showed: the note followed by Gemini's answer.
  const m2 = [...m1, { role: 'assistant', content: bridgeNote('paste this\n```text\nYou are a worker\n```') + 'answer' }, { role: 'user', content: 'next' }];
  const r2 = b.submitRequest({ messages: m2, tools, sessionId: 'ses_N' });
  const j2 = await b.nextJob('W1', 1);
  assert.equal(j2.mode, 'delta');
  assert.deepEqual(j2.messages_delta, [{ role: 'user', content: 'next' }]);
  b.submitResult({ job_id: j2.job_id, content: 'ok' });
  await r2.promise;
});
