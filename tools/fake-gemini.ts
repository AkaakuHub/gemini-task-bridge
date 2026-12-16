#!/usr/bin/env node
// Stands in for a Tasks in Gemini session: polls next_job over MCP and answers with fixed rules.
// Usage: pnpm fake [worker_id] [http://127.0.0.1:8030/mcp]
// Without a worker_id it waits for the bridge to issue one for a new conversation (as a user would
// paste the start prompt), using /admin/state on BRIDGE_API (default http://127.0.0.1:8790).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { JobPayload } from '../src/broker.ts';
import type { ChatMessage } from '../src/hash.ts';
import type { JobChunkJson, StartSubagentReplyJson, StopReplyJson } from '../src/gen/gemini_task_bridge/v1/job_pb.ts';

// A next_job / get_job_chunk reply as Tasks reads it, whatever its status.
type Reply = Record<string, unknown> & JobChunkJson & StartSubagentReplyJson & StopReplyJson;
type Job = JobPayload & { job_id: string; request_mode?: string; conversation_id?: string };
type Answer = { content: string; tool_calls?: { name: string; arguments: Record<string, unknown> }[] };

const api = process.env.BRIDGE_API ?? 'http://127.0.0.1:8790';
async function waitForIssuedId(): Promise<string> {
  for (;;) {
    const st = (await (await fetch(`${api}/admin/state`)).json()) as { waiting_for_new_tasks?: string[] };
    if (st.waiting_for_new_tasks?.length) return st.waiting_for_new_tasks[0];
    await new Promise((r) => setTimeout(r, 300));
  }
}
const firstWorkerId = process.argv[2] || (await waitForIssuedId());
console.log('fake-gemini worker_id', firstWorkerId);
const url = new URL(process.argv[3] ?? 'http://127.0.0.1:8030/mcp');
const waitS = Number(process.env.FAKE_WAIT_S ?? 20);

const client = new Client({ name: 'fake-gemini', version: '0.1.0' });
await client.connect(new StreamableHTTPClientTransport(url));

const listed = (await client.listTools()).tools ?? [];
const findTool = (base: string): string => {
  const hit = listed.find((t) => t.name === base || t.name.startsWith(`${base}_`));
  if (!hit) throw new Error(`MCP tool "${base}*" not found in: ${listed.map((t) => t.name).join(', ')}`);
  return hit.name;
};
const toolNextJob = findTool('next_job');
const toolGetChunk = findTool('get_job_chunk');
const toolSubmitResult = findTool('submit_result');

const transcripts = new Map<string, ChatMessage[]>(); // conversation_id -> what this "Tasks session" has seen for it

async function call(name: string, args: Record<string, unknown>): Promise<Reply> {
  const r = await client.callTool({ name, arguments: args });
  const first = (r.content as { type: string; text?: string }[] | undefined)?.[0];
  const text = first?.text ?? '';
  if (r.isError) throw new Error(text);
  return JSON.parse(text) as Reply;
}

async function readJob(first: Reply): Promise<Job> {
  if (first.parts === undefined) return first as unknown as Job;
  let json = first.payload_json_part ?? '';
  for (let p = 1; p < first.parts; p++)
    json += (await call(toolGetChunk, { job_id: first.job_id, part: p })).payload_json_part;
  return { ...(JSON.parse(json) as JobPayload), job_id: first.job_id!, request_mode: first.request_mode };
}

function decide(job: Job, workerId: string, isSub: boolean): Answer {
  const key = job.conversation_id ?? 'main';
  if (job.mode === 'full' || !transcripts.has(key)) transcripts.set(key, []);
  const transcript = transcripts.get(key)!;
  const msgs = (job.mode === 'full' ? job.messages : job.messages_delta) ?? [];
  transcript.push(...msgs);
  const last = transcript.at(-1);
  const tools = (job.tools ?? []).map((t) => t.name);
  if (isSub) {
    // A sub-agent of this Tasks, polling with its own id: one tool call, then the answer.
    const shell = tools.find((n) => n === 'bash' || n === 'shell');
    if (last?.role === 'user' && shell) {
      return { content: '', tool_calls: [{ name: shell, arguments: { command: 'ls', description: 'List files' } }] };
    }
    return {
      content: `fake-gemini sub-agent ${workerId} (parent conversation ${job.subagent?.parent_conversation_id}) found: ${String(last?.content ?? '').slice(0, 80)}`,
    };
  }
  // OpenCode 1.x calls its sub-agent tool "task", V2 calls it "subagent".
  if (last?.role === 'user' && /subagent|サブエージェント/i.test(last.content ?? '')) {
    const args = { description: 'Look around', prompt: 'List what is in this folder' };
    if (tools.includes('subagent'))
      return {
        content: 'Starting a sub-agent.',
        tool_calls: [{ name: 'subagent', arguments: { ...args, agent: 'general' } }],
      };
    if (tools.includes('task'))
      return {
        content: 'Starting a sub-agent.',
        tool_calls: [{ name: 'task', arguments: { ...args, subagent_type: 'general' } }],
      };
  }
  if (last?.role === 'tool') {
    return { content: `fake-gemini (${workerId}) saw the tool result: ${String(last.content).slice(0, 120)}` };
  }
  const bash = tools.find((n) => n === 'bash');
  if (bash && /run|echo|実行/i.test(last?.content ?? '')) {
    return {
      content: 'Running it.',
      tool_calls: [
        { name: 'bash', arguments: { command: 'echo hello-from-fake-gemini', description: 'Print a test line' } },
      ],
    };
  }
  return { content: `fake-gemini (${workerId}) reply #${transcript.filter((m) => m.role === 'user').length}` };
}

const delayS = Number(process.env.FAKE_DELAY_S ?? 0); // pretend each turn takes this long

async function runWorker(workerId: string, isSub = false): Promise<void> {
  console.log(`[${workerId}] polling ${url} (${toolNextJob})`);
  for (;;) {
    const r = await call(toolNextJob, { worker_id: workerId, wait_s: waitS });
    if (r.status === 'stop') {
      console.log(`[${workerId}] stop: ${r.reason}`);
      return;
    }
    if (r.status === 'start_subagent') {
      console.log(
        `[${workerId}] start_subagent ${r.subagent_worker_id} conv=${r.conversation_id} parent=${r.parent_conversation_id}`,
      );
      runWorker(r.subagent_worker_id!, true).catch((e) => console.log(`[${r.subagent_worker_id}] error ${e.message}`));
      continue;
    }
    if (r.status === 'idle') {
      if (process.env.FAKE_LOG_IDLE) console.log(`[${workerId}] idle ${JSON.stringify(r)}`);
      continue;
    }
    const job = await readJob(r);
    const size = JSON.stringify(job).length;
    const n = job.mode === 'full' ? (job.messages ?? []).length : (job.messages_delta ?? []).length;
    console.log(
      `[${workerId}] ${job.job_id} conv=${job.conversation_id} mode=${job.mode} request=${job.request_mode}${job.use_swarm ? ' use_swarm' : ''}${job.subagent ? ' subagent_of=' + job.subagent.parent_conversation_id : ''}${job.after_cancelled_job ? ' after_cancelled=' + job.after_cancelled_job : ''} messages=${n} chars=${size}`,
    );
    if (job.mode === 'full' && process.env.FAKE_LOG_TOOLS)
      console.log(
        '  tools:',
        JSON.stringify(
          (job.tools ?? [])
            .filter((t) => (process.env.FAKE_LOG_TOOLS === '1' ? true : t.name === process.env.FAKE_LOG_TOOLS))
            .map((t) => (process.env.FAKE_LOG_TOOLS === '1' ? t.name : t)),
        ),
      );
    if (delayS) await new Promise((res) => setTimeout(res, delayS * 1000));
    const reply = decide(job, workerId, isSub);
    const sub = await call(toolSubmitResult, {
      job_id: job.job_id,
      ...reply,
      finish_reason: reply.tool_calls?.length ? 'tool_calls' : 'stop',
    });
    console.log(`[${workerId}] submitted ${job.job_id} ${JSON.stringify(sub)}`);
  }
}

await runWorker(firstWorkerId);
await client.close();
