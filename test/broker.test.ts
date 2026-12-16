import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Broker } from '../src/broker.ts';
import type { BrokerOptions } from '../src/broker.ts';

// The tests read replies as the JSON Tasks gets, whatever their status.
// oxlint-disable-next-line typescript/no-explicit-any
type Wire = Record<string, any>;
const nextJob = (b: Broker, ...args: Parameters<Broker['nextJob']>): Promise<Wire> => b.nextJob(...args);
const getChunk = (b: Broker, ...args: Parameters<Broker['getChunk']>): Wire => b.getChunk(...args);

const tools = [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }];
const sys = { role: 'system', content: 'You are OpenCode.' };

// Worker ids are issued in order, W1 for the first conversation, W2 for the second, ...
function mk(opts: BrokerOptions = {}): Broker {
  let n = 0;
  return new Broker({ maxWaitS: 1, mintWorker: () => `W${++n}`, ...opts });
}

test('first request is full, next is a delta on the same worker', async () => {
  const b = mk();
  const m1 = [sys, { role: 'user', content: 'hello' }];
  const r1 = b.submitRequest({ messages: m1, tools });
  const j1 = await nextJob(b, 'W1', 1);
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
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: call.id, type: 'function', function: { name: 'bash', arguments: '{ "command": "ls" }' } }],
    },
    { role: 'tool', tool_call_id: call.id, content: 'a.txt' },
  ];
  const r2 = b.submitRequest({ messages: m2, tools });
  const j2 = await nextJob(b, 'W1', 1);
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
  const a = await nextJob(b, 'W1', 1);
  const again = await nextJob(b, 'W1', 1);
  assert.equal(a.job_id, again.job_id);
  assert.deepEqual(b.submitResult({ job_id: a.job_id, content: 'x' }), { accepted: true });
  assert.deepEqual(b.submitResult({ job_id: a.job_id, content: 'x' }), { accepted: true, duplicate: true });
  await r.promise;
});

test('an incomplete tool request leaves the job available for correction', async () => {
  const b = mk();
  const request = b.submitRequest({ messages: [{ role: 'user', content: 'check' }], tools });
  await b.nextJob('W1', 1);
  const job_id = request.jobId;
  assert.throws(() => b.submitResult({ job_id, finish_reason: 'tool_calls', content: 'Checking' }));
  assert.equal(b.state().open_jobs, 1);
  b.submitResult({ job_id, finish_reason: 'tool_calls', tool_calls: [{ name: 'bash', arguments: {} }] });
  assert.equal((await request.promise).tool_calls.length, 1);
});

test('unknown tool names are refused so Gemini can fix them', async () => {
  const b = mk();
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'q' }], tools });
  const j = await nextJob(b, 'W1', 1);
  assert.throws(
    () => b.submitResult({ job_id: j.job_id, tool_calls: [{ name: 'rm_all', arguments: {} }] }),
    /unknown_tool|not in this job/,
  );
  b.submitResult({ job_id: j.job_id, content: 'fine' });
  await r.promise;
});

test('idle replies are short; workers are never told to stop unless it is turned on', async () => {
  let t = 1_000_000;
  const b = mk({ now: () => t });
  assert.deepEqual(await nextJob(b, 'W1', 0), { status: 'idle', conversation: 'none' });
  t += 5 * 60 * 60_000;
  assert.equal((await nextJob(b, 'W1', 0)).status, 'idle');
  const b2 = mk({ now: () => t, idleStopMs: 30 * 60_000 });
  await nextJob(b2, 'W1', 0);
  t += 31 * 60_000;
  assert.equal((await nextJob(b2, 'W1', 0)).status, 'stop');
});

test('a long-poll the caller dropped early lowers later waits', async () => {
  const logs: [string, Record<string, unknown>][] = [];
  const b = mk({ maxWaitS: 240, log: (e, d) => logs.push([e, d]) });
  b.noteEarlyClose(2);
  assert.equal(b.waitCapS, null, 'too short to tell');
  b.noteEarlyClose(60.4);
  assert.equal(b.waitCapS, 55);
  b.noteEarlyClose(100);
  assert.equal(b.waitCapS, 55, 'only ever lower');
  assert.equal(logs.find(([e]) => e === 'wait_cap')?.[1].now_s, 55);
});

test('a job times out and the client gets an error', async () => {
  const b = mk({ jobTimeoutMs: 50 });
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'q' }], tools });
  await assert.rejects(r.promise, /did not answer/);
});

test('large payloads are split into parts', async () => {
  const b = mk({ chunkChars: 100 });
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'x'.repeat(450) }], tools });
  const first = await nextJob(b, 'W1', 1);
  assert.ok(first.parts > 1);
  let json = first.payload_json_part;
  for (let p = 1; p < first.parts; p++) json += getChunk(b, first.job_id, p).payload_json_part;
  assert.equal(JSON.parse(json).messages[0].content.length, 450);
  b.submitResult({ job_id: first.job_id, content: 'ok' });
  await r.promise;
});

test('a long-poll wakes up when a job arrives', async () => {
  const b = mk({ maxWaitS: 5 });
  const waiting = nextJob(b, 'W1', 5);
  await new Promise((res) => setTimeout(res, 50));
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'q' }], tools });
  const j = await waiting;
  assert.equal(j.status, 'job');
  b.submitResult({ job_id: j.job_id, content: 'ok' });
  await r.promise;
});

async function turn(
  b: Broker,
  worker: string,
  messages: Parameters<Broker['submitRequest']>[0]['messages'],
  content: string,
  opts: Partial<Parameters<Broker['submitRequest']>[0]> = {},
): Promise<Wire> {
  const r = b.submitRequest({ messages, tools, ...opts });
  const j = await nextJob(b, worker, 1);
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
  const j = await nextJob(b, 'W1', 1);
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
  const j2 = await nextJob(b, 'W1', 1);
  assert.equal(j2.mode, 'delta');
  assert.equal(j2.use_swarm, true);
  b.submitResult({ job_id: j2.job_id, content: 'done' });
  await r.promise;
  const r3 = b.submitRequest({
    messages: [...m2, { role: 'assistant', content: 'done' }, { role: 'user', content: 'small fix' }],
    tools,
  });
  const j3 = await nextJob(b, 'W1', 1);
  assert.equal(j3.mode, 'delta');
  assert.equal(j3.use_swarm, undefined);
  b.submitResult({ job_id: j3.job_id, content: 'k' });
  await r3.promise;
});

test('every new conversation gets its own new Tasks, even when an old one is idle', async () => {
  const b = mk();
  await turn(b, 'W1', [sys, { role: 'user', content: 'A' }], 'a');
  const rB = b.submitRequest({ messages: [sys, { role: 'user', content: 'B' }], tools });
  assert.equal((await nextJob(b, 'W1', 0)).status, 'idle'); // W1 keeps conversation A only
  assert.deepEqual(b.state().waiting_for_new_tasks, ['W2']);
  const jB = await nextJob(b, 'W2', 1); // the user pasted W2's prompt into a new Tasks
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
  const r = b.submitRequest({
    messages: [sys, u, { role: 'assistant', content: 'a' }, { role: 'user', content: 'B' }],
    tools,
  });
  assert.equal((await nextJob(b, 'W1', 0)).status, 'idle');
  const j = await nextJob(b, 'W2', 1);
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
  await nextJob(b, 'W2', 0);
  const r = b.submitRequest({
    messages: [sys, u, { role: 'assistant', content: 'a' }, { role: 'user', content: 'more' }],
    tools,
  });
  assert.equal((await nextJob(b, 'W2', 0)).status, 'idle');
  const j = await nextJob(b, 'W1', 1); // the user resumes the same Tasks
  assert.equal(j.mode, 'delta');
  b.submitResult({ job_id: j.job_id, content: 'ok' });
  await r.promise;
});

test('after a cancel the next request stays a delta on the same worker, and says which reply was lost', async () => {
  const b = mk();
  const u = { role: 'user', content: 'A' };
  await turn(b, 'W1', [sys, u], 'a');
  const m2 = [sys, u, { role: 'assistant', content: 'a' }, { role: 'user', content: 'long one' }];
  // Cancelled before the Tasks read it: nothing to say, plain delta.
  const r0 = b.submitRequest({ messages: m2, tools });
  r0.cancel();
  await assert.rejects(r0.promise, /client went away/);
  // Cancelled after the Tasks read it.
  const r = b.submitRequest({ messages: m2, tools });
  const j = await nextJob(b, 'W1', 1);
  assert.equal(j.mode, 'delta');
  assert.equal(j.after_cancelled_job, undefined);
  r.cancel();
  await assert.rejects(r.promise, /client went away/);
  assert.equal(b.submitResult({ job_id: j.job_id, content: 'late' }).accepted, false);
  const r2 = b.submitRequest({ messages: m2, tools });
  const j2 = await nextJob(b, 'W1', 1);
  assert.equal(j2.mode, 'delta');
  assert.equal(j2.after_cancelled_job, j.job_id);
  assert.equal(j2.messages_delta.length, 1);
  b.submitResult({ job_id: j2.job_id, content: 'ok' });
  await r2.promise;
  // ...only once.
  const r3 = b.submitRequest({
    messages: [...m2, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'B' }],
    tools,
  });
  const j3 = await nextJob(b, 'W1', 1);
  assert.equal(j3.after_cancelled_job, undefined);
  b.submitResult({ job_id: j3.job_id, content: 'b' });
  await r3.promise;
});

test('the client sending back our own turn in another form still continues with a delta', async () => {
  const b = mk();
  const m1 = [sys, { role: 'user', content: 'edit it' }];
  const r1 = b.submitRequest({ messages: m1, tools });
  const j1 = await nextJob(b, 'W1', 1);
  b.submitResult({
    job_id: j1.job_id,
    content: 'Editing.  ',
    tool_calls: [{ name: 'bash', arguments: { command: 'sed x' } }],
  });
  const call = (await r1.promise).tool_calls[0];
  // OpenCode stores the call with its own defaults filled in and drops the text.
  const m2 = [
    ...m1,
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'other',
          type: 'function',
          function: { name: 'bash', arguments: '{"command":"sed x","timeout":120000}' },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'other', content: 'ok' },
  ];
  const r2 = b.submitRequest({ messages: m2, tools });
  const j2 = await nextJob(b, 'W1', 1);
  assert.equal(j2.mode, 'delta');
  assert.equal(j2.messages_delta.length, 1);
  b.submitResult({ job_id: j2.job_id, content: 'done' });
  await r2.promise;
  assert.ok(call);
});

test('hidden tools are not offered', async () => {
  const b = mk({ hideTools: ['subagent'] });
  const two = [...tools, { type: 'function', function: { name: 'subagent', parameters: { type: 'object' } } }];
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'x' }], tools: two });
  const j = await nextJob(b, 'W1', 1);
  assert.deepEqual(
    j.tools.map((t: { name: string }) => t.name),
    ['bash'],
  );
  assert.throws(
    () => b.submitResult({ job_id: j.job_id, tool_calls: [{ name: 'subagent', arguments: {} }] }),
    /not in this job/,
  );
  b.submitResult({ job_id: j.job_id, content: 'ok' });
  await r.promise;
});

test('resend_full turns a delta into the whole conversation', async () => {
  const b = mk();
  const u = { role: 'user', content: 'A' };
  await turn(b, 'W1', [sys, u], 'a');
  const r = b.submitRequest({
    messages: [sys, u, { role: 'assistant', content: 'a' }, { role: 'user', content: 'B' }],
    tools,
  });
  const j = await nextJob(b, 'W1', 1, { resendFull: true });
  assert.equal(j.mode, 'full');
  assert.equal(j.messages.length, 3);
  b.submitResult({ job_id: j.job_id, content: 'b' });
  await r.promise;
});

const assistantCall = (id: string) => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id, type: 'function', function: { name: 'bash', arguments: '{}' } }],
});

test('full resends cut long tool outputs from older turns, not recent ones', async () => {
  const b = mk({ trimToolChars: 300, trimKeepRecent: 2 });
  const big = 'x'.repeat(1000);
  const msgs = [
    sys,
    { role: 'user', content: 'go' },
    assistantCall('c1'),
    { role: 'tool', tool_call_id: 'c1', content: big },
    assistantCall('c2'),
    { role: 'tool', tool_call_id: 'c2', content: big },
  ];
  const r = b.submitRequest({ messages: msgs, tools });
  const j = await nextJob(b, 'W1', 1);
  assert.equal(j.mode, 'full');
  assert.ok(j.messages[2].content.length < 400);
  assert.match(j.messages[2].content, /left out 800 characters/);
  assert.equal(j.messages[4].content.length, 1000);
  b.submitResult({ job_id: j.job_id, content: 'done' });
  await r.promise;
});

test('split jobs say where the newest message starts', async () => {
  const b = mk({ chunkChars: 200 });
  const msgs = [
    sys,
    { role: 'user', content: 'q'.repeat(900) },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'last one' },
  ];
  const r = b.submitRequest({ messages: msgs, tools });
  const j = await nextJob(b, 'W1', 1);
  assert.equal(j.latest_role, 'user');
  let text = '';
  for (let p = 0; p < j.parts; p++) text += getChunk(b, j.job_id, p).payload_json_part;
  const at = text.lastIndexOf('last one');
  assert.ok(Math.floor(at / 200) >= j.tail_part);
  assert.ok(j.tail_part >= Math.floor(text.lastIndexOf('{"content":"last one"') / 200));
  b.submitResult({ job_id: j.job_id, content: 'x' });
  await r.promise;
});

test('idle says what the conversation waits for; with the tool-wait stop turned on, a long tool run stops the Tasks and the next request asks to resume', async () => {
  let t = 1_000_000;
  const b = mk({ now: () => t, toolWaitStopMs: 15 * 60_000 });
  const m1 = [sys, { role: 'user', content: 'render' }];
  const r1 = b.submitRequest({ messages: m1, tools });
  const j1 = await nextJob(b, 'W1', 0);
  b.submitResult({ job_id: j1.job_id, tool_calls: [{ name: 'bash', arguments: { command: 'render' } }] });
  const call = (await r1.promise).tool_calls[0];
  const idle = await nextJob(b, 'W1', 0);
  assert.equal(idle.status, 'idle');
  assert.equal(idle.conversation, 'opencode_running_tools');
  assert.deepEqual(idle.tools, ['bash']);
  t += 16 * 60_000;
  const stop = await nextJob(b, 'W1', 0);
  assert.equal(stop.status, 'stop');
  assert.match(stop.reason, /bash/);
  const m2 = [
    ...m1,
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: call.id, type: 'function', function: { name: 'bash', arguments: call.arguments } }],
    },
    { role: 'tool', tool_call_id: call.id, content: 'done' },
  ];
  const r2 = b.submitRequest({ messages: m2, tools });
  assert.equal(r2.resumeNeeded, true);
  assert.equal(r2.resumeWorkerId, 'W1');
  const j2 = await nextJob(b, 'W1', 0);
  assert.equal(j2.mode, 'delta');
  b.submitResult({ job_id: j2.job_id, content: 'ok' });
  await r2.promise;
  const r3 = b.submitRequest({
    messages: [...m2, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'x' }],
    tools,
  });
  assert.equal(r3.resumeNeeded, false);
  const j3 = await nextJob(b, 'W1', 0);
  b.submitResult({ job_id: j3.job_id, content: 'y' });
  await r3.promise;
});

test('ids not issued by the bridge are refused, and the issued one gets the job', async () => {
  const known = new Set<string>();
  const shown: string[] = [];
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
  await assert.rejects(nextJob(b, 'W9', 0), /not registered/);
  const j = await nextJob(b, 'uuid-1', 1);
  assert.equal(j.mode, 'full');
  b.submitResult({ job_id: j.job_id, content: 'a' });
  await r.promise;
  const r2 = b.submitRequest({
    messages: [
      sys,
      { role: 'user', content: 'A' },
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'B' },
    ],
    tools,
  });
  const j2 = await nextJob(b, 'uuid-1', 1);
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
  const j = await nextJob(b, 'W2', 1);
  b.submitResult({ job_id: j.job_id, content: 'a' });
  await r2.promise;
});

test('reuseIdle=true reuses a live idle worker without minting and sends mode=full', async () => {
  let t = 1_000;
  const events: Record<string, unknown>[] = [];
  const b = mk({
    reuseIdle: true,
    reuseQuietMs: 10_000,
    now: () => t,
    workerStaleMs: 600_000,
    onEvent: (type, data) => events.push({ type, ...data }),
  });

  await turn(b, 'W1', [sys, { role: 'user', content: 'A' }], 'a');
  t += 11_000; // conversation A has been quiet longer than reuseQuietMs
  const waiting = nextJob(b, 'W1', 1);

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
  const jB = await nextJob(b, 'W2', 1);
  b.submitResult({ job_id: jB.job_id, content: 'b' });
  await rB.promise;
});

test('onEvent emits lifecycle events in order', async () => {
  const events: Record<string, unknown>[] = [];
  const b = mk({ onEvent: (type, data) => events.push({ type, ...data }) });
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'hi' }], tools });
  const j = await nextJob(b, 'W1', 1);
  b.submitResult({ job_id: j.job_id, content: 'hello' });
  await r.promise;
  b.release('W1');
  assert.deepEqual(
    events.map((e) => e.type),
    ['worker_minted', 'job_queued', 'worker_joined', 'job_done', 'worker_released'],
  );
});

test('an OpenCode sub-agent gets its own sub-agent worker, started by the parent Tasks, and talks to the bridge itself', async () => {
  const b = mk({ reuseIdle: true, subagentPrompt: (id) => `PROMPT ${id}`, subWaitS: 1, subDoneWaitMs: 0 });
  const m1 = [sys, { role: 'user', content: 'hello' }];
  const r1 = b.submitRequest({ messages: m1, tools, sessionId: 'ses_P' });
  const j1 = await nextJob(b, 'W1', 1);
  assert.equal(j1.mode, 'full');
  b.submitResult({ job_id: j1.job_id, tool_calls: [{ name: 'bash', arguments: { command: 'task' } }] });
  const call = (await r1.promise).tool_calls[0];

  // OpenCode runs the sub-agent tool: a child session with the parent header.
  const c1 = [sys, { role: 'user', content: 'CHILD find x' }];
  const rc1 = b.submitRequest({ messages: c1, tools, sessionId: 'ses_C', parentSessionId: 'ses_P' });
  assert.equal(rc1.waitingForNewTasks, false, 'no new Tasks to paste');
  const sub = rc1.workerId!;
  assert.match(sub, /^sub-/);

  // The parent Tasks is asked to start a sub-agent; it does not get the job itself.
  const n = await nextJob(b, 'W1', 1);
  assert.equal(n.status, 'start_subagent');
  assert.equal(n.subagent_worker_id, sub);
  assert.equal(n.subagent_prompt, `PROMPT ${sub}`);
  assert.equal(n.parent_conversation_id, j1.conversation_id);
  assert.equal((await nextJob(b, 'W1', 0)).status, 'idle', 'asked once');

  // The sub-agent polls with its own id.
  const jc1 = await nextJob(b, sub, 1);
  assert.equal(jc1.mode, 'full');
  assert.equal(jc1.subagent.parent_conversation_id, j1.conversation_id);
  assert.notEqual(jc1.conversation_id, j1.conversation_id);
  b.submitResult({ job_id: jc1.job_id, tool_calls: [{ name: 'bash', arguments: { command: 'grep x' } }] });
  const ccall = (await rc1.promise).tool_calls[0];

  // A new session meanwhile must not take W1, and never a sub-agent id.
  const other = b.submitRequest({ messages: [sys, { role: 'user', content: 'unrelated' }], tools, sessionId: 'ses_O' });
  assert.equal(other.workerId, 'W2');

  // The child's next turn goes to the same sub-agent as a delta.
  const c2 = [
    ...c1,
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: ccall.id, type: 'function', function: { name: 'bash', arguments: ccall.arguments } }],
    },
    { role: 'tool', tool_call_id: ccall.id, content: 'x.js' },
  ];
  const rc2 = b.submitRequest({ messages: c2, tools, sessionId: 'ses_C', parentSessionId: 'ses_P' });
  assert.equal(rc2.workerId, sub);
  assert.equal((await nextJob(b, 'W1', 0)).status, 'idle', 'the parent is not asked again');
  const jc2 = await nextJob(b, sub, 1);
  assert.equal(jc2.mode, 'delta');
  assert.equal(jc2.messages_delta.length, 1);
  b.submitResult({ job_id: jc2.job_id, content: 'found in x.js' });
  await rc2.promise;
  // The child conversation ended: the sub-agent is told to stop.
  assert.equal((await nextJob(b, sub, 1)).status, 'stop');

  // The parent gets the sub-agent's answer and continues with a delta.
  const m2 = [
    ...m1,
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: call.id, type: 'function', function: { name: 'bash', arguments: call.arguments } }],
    },
    { role: 'tool', tool_call_id: call.id, content: 'found in x.js' },
  ];
  const r2 = b.submitRequest({ messages: m2, tools, sessionId: 'ses_P' });
  const j2 = await nextJob(b, 'W1', 1);
  assert.equal(j2.mode, 'delta');
  assert.equal(j2.conversation_id, j1.conversation_id);
  b.submitResult({ job_id: j2.job_id, content: 'ok' });
  await r2.promise;
  other.promise.catch(() => {});
  b.cancel(other.jobId);
});

test('if the sub-agent never shows up, the parent is asked again and the job goes in full', async () => {
  let t = 1_000_000;
  const b = mk({ now: () => t, respawnMs: 120_000, subWaitS: 0 });
  const r1 = b.submitRequest({ messages: [sys, { role: 'user', content: 'hi' }], tools, sessionId: 'ses_P' });
  const j1 = await nextJob(b, 'W1', 0);
  b.submitResult({ job_id: j1.job_id, content: 'hi' });
  await r1.promise;
  const rc = b.submitRequest({
    messages: [sys, { role: 'user', content: 'CHILD' }],
    tools,
    sessionId: 'ses_C',
    parentSessionId: 'ses_P',
  });
  const first = await nextJob(b, 'W1', 0);
  assert.equal(first.status, 'start_subagent');
  t += 60_000;
  assert.equal((await nextJob(b, 'W1', 0)).status, 'idle');
  t += 61_000;
  const again = await nextJob(b, 'W1', 0);
  assert.equal(again.status, 'start_subagent');
  assert.equal(again.subagent_worker_id, first.subagent_worker_id);
  const jc = await nextJob(b, first.subagent_worker_id, 0);
  assert.equal(jc.mode, 'full');
  b.submitResult({ job_id: jc.job_id, content: 'child done' });
  await rc.promise;
});

test('session ids keep two conversations with the same opening apart', async () => {
  const b = mk();
  const m = [sys, { role: 'user', content: 'hi' }];
  const ra = b.submitRequest({ messages: m, tools, sessionId: 'ses_A' });
  const ja = await nextJob(b, 'W1', 1);
  b.submitResult({ job_id: ja.job_id, content: 'hello' });
  await ra.promise;
  const next = [...m, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'more' }];
  const rb = b.submitRequest({ messages: next, tools, sessionId: 'ses_B' });
  assert.equal(rb.workerId, 'W2', 'another session never continues ses_A');
  const rc = b.submitRequest({ messages: next, tools, sessionId: 'ses_A' });
  assert.equal(rc.workerId, 'W1');
  const jc = await nextJob(b, 'W1', 1);
  assert.equal(jc.mode, 'delta');
  rb.promise.catch(() => {});
  b.cancel(rb.jobId);
  b.submitResult({ job_id: jc.job_id, content: 'x' });
  await rc.promise;
});

test('the start prompt the bridge put in a reply is cut out before hashing and before Gemini', async () => {
  const { bridgeNote } = await import('../src/hash.ts');
  const b = mk();
  const m1 = [sys, { role: 'user', content: 'hello' }];
  const r1 = b.submitRequest({ messages: m1, tools, sessionId: 'ses_N' });
  const j1 = await nextJob(b, 'W1', 1);
  b.submitResult({ job_id: j1.job_id, content: 'answer' });
  await r1.promise;
  // OpenCode sends back what it showed: the note followed by Gemini's answer.
  const m2 = [
    ...m1,
    { role: 'assistant', content: bridgeNote('paste this\n```text\nYou are a worker\n```') + 'answer' },
    { role: 'user', content: 'next' },
  ];
  const r2 = b.submitRequest({ messages: m2, tools, sessionId: 'ses_N' });
  const j2 = await nextJob(b, 'W1', 1);
  assert.equal(j2.mode, 'delta');
  assert.deepEqual(j2.messages_delta, [{ role: 'user', content: 'next' }]);
  b.submitResult({ job_id: j2.job_id, content: 'ok' });
  await r2.promise;
});

test('reuseIdle=true leaves a recently active conversation its Tasks; a second window gets a new one', async () => {
  let t = 1_000;
  const b = mk({ reuseIdle: true, reuseQuietMs: 10_000, now: () => t, workerStaleMs: 600_000 });
  await turn(b, 'W1', [sys, { role: 'user', content: 'A' }], 'a', { sessionId: 'ses_A' });
  t += 3_000; // A is only waiting for its user
  const rB = b.submitRequest({ messages: [sys, { role: 'user', content: 'B' }], tools, sessionId: 'ses_B' });
  assert.equal(rB.workerId, 'W2');
  assert.deepEqual(b.state().waiting_for_new_tasks, ['W2']);
  // A comes back: still W1, still a delta.
  const rA = b.submitRequest({
    messages: [
      sys,
      { role: 'user', content: 'A' },
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'A2' },
    ],
    tools,
    sessionId: 'ses_A',
  });
  assert.equal(rA.workerId, 'W1');
  const jA = await nextJob(b, 'W1', 1);
  assert.equal(jA.mode, 'delta');
  const jB = await nextJob(b, 'W2', 1);
  assert.equal(jB.mode, 'full');
  b.submitResult({ job_id: jA.job_id, content: 'a2' });
  b.submitResult({ job_id: jB.job_id, content: 'b' });
  await Promise.all([rA.promise, rB.promise]);
});

test('two conversations at once: each has its own Tasks and both long-polls wake', async () => {
  const b = mk({ maxWaitS: 5 });
  const rA = b.submitRequest({ messages: [sys, { role: 'user', content: 'A' }], tools, sessionId: 'ses_A' });
  const rB = b.submitRequest({ messages: [sys, { role: 'user', content: 'B' }], tools, sessionId: 'ses_B' });
  assert.deepEqual([rA.workerId, rB.workerId], ['W1', 'W2']);
  const j1 = await nextJob(b, 'W1', 1);
  const j2 = await nextJob(b, 'W2', 1);
  b.submitResult({ job_id: j1.job_id, content: 'a' });
  b.submitResult({ job_id: j2.job_id, content: 'b' });
  await Promise.all([rA.promise, rB.promise]);
  // Both Tasks now wait at the same time; each wakes for its own conversation only.
  const t0 = Date.now();
  const w1 = nextJob(b, 'W1', 5);
  const w2 = nextJob(b, 'W2', 5);
  await new Promise((res) => setTimeout(res, 50));
  const rB2 = b.submitRequest({
    messages: [
      sys,
      { role: 'user', content: 'B' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'B2' },
    ],
    tools,
    sessionId: 'ses_B',
  });
  const rA2 = b.submitRequest({
    messages: [
      sys,
      { role: 'user', content: 'A' },
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'A2' },
    ],
    tools,
    sessionId: 'ses_A',
  });
  const [k1, k2] = await Promise.all([w1, w2]);
  assert.ok(Date.now() - t0 < 2_000, 'both woke right away');
  assert.equal(k1.job_id, rA2.jobId);
  assert.equal(k2.job_id, rB2.jobId);
  assert.equal(k1.mode, 'delta');
  assert.equal(k2.mode, 'delta');
  b.submitResult({ job_id: k1.job_id, content: 'a2' });
  b.submitResult({ job_id: k2.job_id, content: 'b2' });
  await Promise.all([rA2.promise, rB2.promise]);
});

test('a second next_job for the same Tasks (a dropped call plus its retry) still wakes right away', async () => {
  const b = mk({ maxWaitS: 5 });
  await turn(b, 'W1', [sys, { role: 'user', content: 'A' }], 'a');
  const t0 = Date.now();
  const dropped = nextJob(b, 'W1', 5);
  const retry = nextJob(b, 'W1', 5);
  await new Promise((res) => setTimeout(res, 50));
  const r = b.submitRequest({
    messages: [
      sys,
      { role: 'user', content: 'A' },
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'A2' },
    ],
    tools,
  });
  const [x, y] = await Promise.all([dropped, retry]);
  assert.ok(Date.now() - t0 < 2_000, 'neither waited for its deadline');
  assert.equal(x.job_id, r.jobId);
  assert.equal(y.job_id, r.jobId);
  b.submitResult({ job_id: y.job_id, content: 'a2' });
  await r.promise;
});
