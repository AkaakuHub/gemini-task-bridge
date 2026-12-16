// Every reply the bridge sends Tasks has to parse as its message in proto/gemini_task_bridge/v1/job.proto,
// with no fields the proto does not know. A field added to one side only fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromJson, fromJsonString } from '@bufbuild/protobuf';
import type { DescMessage, JsonObject } from '@bufbuild/protobuf';
import { Broker } from '../src/broker.ts';
import {
  IdleReplySchema,
  JobChunkSchema,
  JobHeadSchema,
  JobPayloadSchema,
  StartSubagentReplySchema,
  StopReplySchema,
  SubmitResultResponseSchema,
} from '../src/gen/gemini_task_bridge/v1/job_pb.ts';

const tools = [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }];
const sys = { role: 'system', content: 'You are OpenCode.' };

function parses(schema: DescMessage, json: unknown): void {
  assert.doesNotThrow(() => fromJson(schema, json as JsonObject), `${schema.typeName}: ${JSON.stringify(json)}`);
}

// A whole job is JobHead and JobPayload fields at one level.
function parsesWholeJob(reply: object): void {
  const head: Record<string, unknown> = {};
  const payload: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(reply))
    (JobHeadSchema.fields.some((f) => f.jsonName === k) ? head : payload)[k] = v;
  parses(JobHeadSchema, head);
  parses(JobPayloadSchema, payload);
}

test('job, delta, idle and submit replies match job.proto', async () => {
  let n = 0;
  const b = new Broker({ maxWaitS: 1, mintWorker: () => `W${++n}` });
  parses(IdleReplySchema, await b.nextJob('W9', 0));

  const m1 = [sys, { role: 'user', content: 'hello' }];
  const r1 = b.submitRequest({ messages: m1, tools });
  const j1 = await b.nextJob('W1', 1);
  parsesWholeJob(j1);
  const done = b.submitResult({
    job_id: 'job_id' in j1 ? j1.job_id : '',
    tool_calls: [{ name: 'bash', arguments: { command: 'ls' } }],
  });
  parses(SubmitResultResponseSchema, done);
  const call = (await r1.promise).tool_calls[0];

  const m2 = [
    ...m1,
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: call.id, type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }],
    },
    { role: 'tool', tool_call_id: call.id, content: 'a.txt' },
  ];
  const r2 = b.submitRequest({ messages: m2, tools: [] });
  const j2 = await b.nextJob('W1', 1);
  parsesWholeJob(j2);
  assert.deepEqual('tools' in j2 && j2.tools, [], 'changed tools are sent even when empty');
  parses(IdleReplySchema, await b.nextJob('W2', 0));
  b.submitResult({ job_id: 'job_id' in j2 ? j2.job_id : '', content: 'ok' });
  await r2.promise;
});

test('chunked jobs and their joined payload match job.proto', async () => {
  const b = new Broker({ maxWaitS: 1, chunkChars: 100, mintWorker: () => 'W1' });
  const r = b.submitRequest({ messages: [sys, { role: 'user', content: 'x'.repeat(450) }], tools });
  const first = await b.nextJob('W1', 1);
  parses(JobChunkSchema, first);
  assert.ok('parts' in first && 'job_id' in first);
  let json = first.payload_json_part;
  for (let p = 1; p < first.parts; p++) {
    const part = b.getChunk(first.job_id, p);
    parses(JobChunkSchema, part);
    if ('payload_json_part' in part) json += part.payload_json_part;
  }
  assert.doesNotThrow(() => fromJsonString(JobPayloadSchema, json));
  b.submitResult({ job_id: first.job_id, content: 'ok' });
  await r.promise;
});

test('start_subagent and stop replies match job.proto', async () => {
  const b = new Broker({ maxWaitS: 1, reuseIdle: true, subWaitS: 1, subDoneWaitMs: 0, mintWorker: () => 'W1' });
  const r1 = b.submitRequest({ messages: [sys, { role: 'user', content: 'hello' }], tools, sessionId: 'ses_P' });
  const j1 = await b.nextJob('W1', 1);
  b.submitResult({
    job_id: 'job_id' in j1 ? j1.job_id : '',
    tool_calls: [{ name: 'bash', arguments: { command: 'task' } }],
  });
  await r1.promise;
  const rc = b.submitRequest({
    messages: [sys, { role: 'user', content: 'CHILD' }],
    tools,
    sessionId: 'ses_C',
    parentSessionId: 'ses_P',
  });
  parses(StartSubagentReplySchema, await b.nextJob('W1', 1));
  const sub = rc.workerId!;
  const jc = await b.nextJob(sub, 1);
  parsesWholeJob(jc);
  b.submitResult({ job_id: 'job_id' in jc ? jc.job_id : '', content: 'found' });
  await rc.promise;
  parses(StopReplySchema, await b.nextJob(sub, 1));
});
