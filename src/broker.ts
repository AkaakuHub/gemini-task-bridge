// Links OpenCode conversations (lanes) to Tasks in Gemini sessions (workers).
// By default each new conversation gets a new worker id; set reuseIdle: true to reuse live idle workers.
import { randomUUID, randomBytes } from 'node:crypto';
import type { JsonValue } from '@bufbuild/protobuf';
import { chainHashes, sha256, stableStringify, splitSystem } from './hash.ts';
import type { ChatMessage, RawMessage } from './hash.ts';
import { toolNames } from './tools.ts';
import type { ToolNames } from './tools.ts';
import type {
  IdleReplyJson,
  JobChunkJson,
  JobHeadJson,
  JobPayloadJson,
  StartSubagentReplyJson,
  StopReplyJson,
  SubmitResultResponseJson,
  ToolDefJson,
} from './gen/gemini_task_bridge/v1/job_pb.ts';

// What Tasks sees for one job (see the start prompt). The shapes come from proto/gemini_task_bridge/v1/job.proto.
export type ToolDef = ToolDefJson;

export type JobPayload = Omit<JobPayloadJson, 'mode' | 'messages' | 'tools' | 'messages_delta'> & {
  mode: 'full' | 'delta';
  messages?: ChatMessage[];
  tools?: ToolDef[];
  messages_delta?: ChatMessage[];
};

export interface ResultToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type FinishReason = 'stop' | 'tool_calls' | 'length';

// What OpenCode gets back for one request.
export interface JobResult {
  content: string;
  tool_calls: ResultToolCall[];
  finish_reason: FinishReason;
}

export interface SubmitInput {
  job_id: string;
  content?: unknown;
  tool_calls?: { name?: string; arguments?: unknown; function?: { name?: string; arguments?: unknown } }[];
  finish_reason?: string;
}

export interface OpenAiTool {
  type?: string;
  name?: string;
  description?: string;
  parameters?: JsonValue;
  function?: { name?: string; description?: string; parameters?: JsonValue };
}

export type BrokerEventType =
  | 'resume_needed'
  | 'job_done'
  | 'worker_released'
  | 'subagent_requested'
  | 'worker_joined'
  | 'worker_minted'
  | 'job_queued'
  | 'job_failed';

export type LogFn = (event: string, data: Record<string, unknown>) => void;
export type EventFn = (type: BrokerEventType, payload: Record<string, unknown>) => void;

interface Lane {
  id: string;
  sessionId: string | null;
  parentLaneId: string | null;
  awaitingTools: boolean;
  workerId: string | null;
  hashes: string[];
  sentLen: number;
  sentHash: string | null;
  systemHash: string | null;
  toolsHash: string | null;
  busy: boolean;
  dirty: boolean;
  lastActive: number;
  cancelledJob?: string | null;
  lastToolNames?: string[];
}

interface WorkerState {
  id: string;
  lastSeen: number;
  lastJobAt: number;
  laneId: string | null;
  stopped?: boolean;
}

interface SubWorker {
  id: string;
  parentWorkerId: string;
  laneId: string;
  state: 'pending' | 'notified' | 'active' | 'done';
  notifiedAt: number;
}

interface Job {
  id: string;
  laneId: string;
  mode: 'task' | 'swarm';
  workerId: string | null;
  status: 'queued' | 'assigned' | 'done' | 'failed';
  createdAt: number;
  fetchedAt: number | null;
  payload: JobPayload;
  chunks: string[] | null;
  latest?: { latest_role: string; tail_part?: number } | null;
  tools: ToolDef[];
  convo: ChatMessage[];
  system: string;
  systemHash: string;
  toolsHash: string;
  result: JobResult | null;
  promise: Promise<JobResult>;
  resolve: (r: JobResult) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type WaitingFor =
  | { conversation: 'opencode_running_tools'; tools: string[]; since_s: number }
  | { conversation: 'waiting_for_user'; since_s: number }
  | { conversation: 'none' };

// next_job / get_job_chunk replies. A job's payload is sent at the same level as its head.
export type JobHead = JobHeadJson & {
  status: 'job';
  job_id: string;
  conversation_id: string;
  request_mode: Job['mode'];
};

export type WholeJobReply = JobHead & JobPayload;

export type ChunkReply = JobChunkJson & JobHead & { part: number; parts: number; payload_json_part: string };

export type JobReply = WholeJobReply | ChunkReply;
export type IdleReply = IdleReplyJson & { status: 'idle' } & WaitingFor;

// proto JSON reads null as an unset field; the bridge has always sent null here when the parent is gone.
export type StartSubagentReply = Omit<StartSubagentReplyJson, 'parent_conversation_id'> & {
  status: 'start_subagent';
  subagent_worker_id: string;
  conversation_id: string;
  parent_conversation_id: string | null;
  subagent_prompt: string;
};

export type StopReply = StopReplyJson & { status: 'stop'; reason: string };

export type NextJobReply = JobReply | IdleReply | StartSubagentReply | StopReply;

export interface SubmitRequestResult {
  jobId: string;
  workerId: string | null;
  waitingForNewTasks: boolean;
  resumeNeeded: boolean;
  resumeWorkerId: string | null;
  promise: Promise<JobResult>;
  cancel: () => void;
}

export interface BrokerState {
  subagents: { id: string; parent_worker: string; lane: string; state: SubWorker['state'] }[];
  workers: { id: string; lane: string | null; last_seen_s_ago: number; stale: boolean; waiting_jobs: number }[];
  lanes: {
    id: string;
    worker: string | null;
    session: string | null;
    subagent_of: string | null;
    sent_len: number;
    busy: boolean;
    idle_s: number;
  }[];
  waiting_for_new_tasks: string[];
  open_jobs: number;
}

export const DEFAULTS = {
  maxWaitS: 240, // longest next_job long-poll (lowered by itself if the caller gives up sooner)
  jobTimeoutMs: 15 * 60 * 1000, // Gemini has this long to submit a result
  workerStaleMs: 3 * 60 * 1000, // no next_job for this long = worker gone
  idleStopMs: 0, // tell a worker to stop after this much quiet (0: never; a stopped Tasks does not wake up by itself)
  chunkChars: 32 * 1024, // split job payloads larger than this
  reuseIdle: false, // reuse live idle workers for new conversations instead of minting new Tasks
  reuseQuietMs: 15 * 60_000, // ...but only a worker whose conversations have been quiet this long
  toolWaitStopMs: 0, // tell the Tasks to stop when OpenCode runs one tool step for this long (0: never)
  subWaitS: 120, // longest next_job long-poll for a sub-agent worker
  subDoneWaitMs: 5_000, // a sub-agent whose conversation has ended is told to stop after this
  respawnMs: 120_000, // ask the parent again if a sub-agent has not called next_job by then
  hideTools: [], // OpenCode tools Gemini is not offered (and may not call)
  trimToolChars: 6_000, // in full resends, shorten older tool outputs longer than this (0: never)
  trimKeepRecent: 6, // ...but never the last this many messages
};

export type BrokerConfig = Omit<typeof DEFAULTS, 'hideTools'> & {
  hideTools: string[];
  mintWorker: () => string;
  isKnownWorker?: (id: string) => boolean;
  subagentPrompt?: (id: string) => string;
};

export type BrokerOptions = Partial<BrokerConfig> & {
  now?: () => number;
  log?: LogFn;
  onEvent?: EventFn;
  deviceName?: string;
};

export class BridgeError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export class Broker {
  readonly cfg: BrokerConfig;
  readonly now: () => number;
  readonly workers = new Map<string, WorkerState>();
  readonly lanes = new Map<string, Lane>();
  readonly jobs = new Map<string, Job>();
  waitCapS: number | null = null; // learned from callers that gave up on a long-poll before it ended
  readonly minted = new Set<string>(); // worker ids issued for a conversation whose Tasks has not called next_job yet
  // Sub-agent workers: one per OpenCode sub-agent session. A sub-agent that the parent Tasks starts
  // polls with this id itself, so the sub-agent's conversation never goes through the parent's context.
  readonly subWorkers = new Map<string, SubWorker>();
  readonly waiters = new Map<string, Set<() => void>>(); // one waiter per open next_job call
  readonly log: LogFn;
  readonly onEvent: EventFn;
  readonly tools: ToolNames;

  constructor(opts: BrokerOptions = {}) {
    this.cfg = { ...DEFAULTS, mintWorker: () => randomUUID(), ...opts };
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? (() => {});
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};
    this.tools = toolNames(opts.deviceName ?? '');
  }

  // ---------- OpenCode side ----------

  // Returns {promise, cancel}. promise resolves to {content, tool_calls, finish_reason}.
  // One conversation stays on one worker (Tasks session) and gets deltas.
  // swarm only adds a flag asking that Tasks to use its own swarm for this turn.
  // sessionId / parentSessionId come from OpenCode's x-opencode-session-id and
  // x-opencode-parent-session-id headers. A sub-agent session (one with a parent) goes to
  // its parent's Tasks, marked as a sub-agent conversation, instead of a new Tasks.
  submitRequest({
    swarm = false,
    messages,
    tools = [],
    sessionId = null,
    parentSessionId = null,
  }: {
    swarm?: boolean;
    messages: RawMessage[];
    tools?: OpenAiTool[] | null;
    sessionId?: string | null;
    parentSessionId?: string | null;
  }): SubmitRequestResult {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new BridgeError('bad_request', 'messages is empty');
    }
    const { system, convo } = splitSystem(messages);
    const toolDefs: ToolDef[] = (tools ?? [])
      .map((t) => ({
        name: t.function?.name ?? t.name,
        description: t.function?.description ?? t.description ?? '',
        parameters: t.function?.parameters ?? t.parameters ?? {},
      }))
      .filter((t) => t.name === undefined || !this.cfg.hideTools.includes(t.name));
    const hashes = chainHashes(convo);
    const systemHash = sha256(system);
    const toolsHash = sha256(stableStringify(toolDefs));

    let payload: JobPayload;
    const parent = parentSessionId ? this.#laneBySession(parentSessionId) : null;
    let lane: Lane | null;
    if (parent && parent.workerId && !this.subWorkers.has(parent.workerId)) {
      // A sub-agent of a conversation we know. It gets its own sub-agent worker id; the parent
      // Tasks is asked (status "start_subagent") to start one of its own sub-agents with that id.
      lane = this.#laneBySession(sessionId);
      if (!lane || lane.parentLaneId !== parent.id) {
        if (lane) this.#dropLane(lane.id);
        lane = this.#newLane({ sessionId, parentLaneId: parent.id });
      }
      let sw = lane.workerId ? this.subWorkers.get(lane.workerId) : undefined;
      if (!sw) {
        sw = {
          id: 'sub-' + randomUUID(),
          parentWorkerId: parent.workerId as string,
          laneId: lane.id,
          state: 'pending',
          notifiedAt: 0,
        };
        this.subWorkers.set(sw.id, sw);
        lane.workerId = sw.id;
      }
      const live = sw.state === 'active' && !this.#subStale(sw);
      if (!live) sw.state = sw.state === 'notified' ? 'notified' : 'pending';
      if (live && this.#continues(lane, hashes)) {
        payload = { mode: 'delta', messages_delta: convo.slice(lane.sentLen) };
        if (lane.systemHash !== systemHash) payload.system_update = system;
        if (lane.toolsHash !== toolsHash) payload.tools = toolDefs;
      } else {
        payload = { mode: 'full', client_system: system, messages: convo, tools: toolDefs };
      }
      payload.subagent = { parent_conversation_id: parent.id };
    } else {
      const own = sessionId ? this.#laneBySession(sessionId) : null;
      lane = own ? (this.#continues(own, hashes) ? own : null) : this.#findContinuation(hashes, sessionId);
      if (lane) {
        payload = { mode: 'delta', messages_delta: convo.slice(lane.sentLen) };
        if (lane.systemHash !== systemHash) payload.system_update = system;
        if (lane.toolsHash !== toolsHash) payload.tools = toolDefs;
        if (lane.cancelledJob) payload.after_cancelled_job = lane.cancelledJob;
      } else {
        // Undo, edit or manual compaction of a known conversation: same Tasks, full resend.
        if (own) this.log('full_resend', this.#whyFull(own, hashes, convo));
        lane = (own && !own.busy ? own : null) ?? this.#findRewound(hashes, sessionId) ?? this.#newLane({ sessionId });
        if (sessionId && !lane.sessionId) lane.sessionId = sessionId;
        payload = { mode: 'full', client_system: system, messages: convo, tools: toolDefs };
      }
    }
    if (swarm) payload.use_swarm = true;
    if (payload.mode === 'full') this.#trimOldToolOutputs(payload);
    lane.cancelledJob = null;
    const mode = swarm ? 'swarm' : 'task';

    let resolve!: (r: JobResult) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<JobResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const job: Job = {
      id: 'job_' + randomUUID().slice(0, 12),
      laneId: lane.id,
      mode,
      workerId: lane.workerId,
      status: 'queued',
      createdAt: this.now(),
      fetchedAt: null,
      payload,
      chunks: null,
      tools: toolDefs,
      convo,
      system,
      systemHash,
      toolsHash,
      result: null,
      promise,
      resolve,
      reject,
      timer: setTimeout(() => this.#expire(job.id), this.cfg.jobTimeoutMs),
    };
    lane.busy = true;
    lane.dirty = false;
    lane.awaitingTools = false;
    lane.lastActive = this.now();
    this.jobs.set(job.id, job);
    this.#encodeChunks(job);
    this.#dispatch(job);
    this.log('request', {
      job: job.id,
      lane: job.laneId,
      mode,
      payload: payload.mode,
      convo: convo.length,
      ...(payload.subagent ? { subagent_of: payload.subagent.parent_conversation_id } : {}),
    });
    // The Tasks for this conversation stopped (told to stop, or gone quiet): it has to be told to go on.
    const workerId = job.workerId!; // set by #dispatch
    const resumeNeeded = !this.minted.has(workerId) && this.#needsResume(workerId);
    const resumeWorkerId = this.subWorkers.get(workerId)?.parentWorkerId ?? workerId;
    if (resumeNeeded) this.#emit('resume_needed', { worker_id: resumeWorkerId, lane_id: job.laneId, job_id: job.id });
    return {
      jobId: job.id,
      workerId: job.workerId,
      waitingForNewTasks: this.minted.has(workerId),
      resumeNeeded,
      resumeWorkerId,
      promise: job.promise,
      cancel: () => this.cancel(job.id),
    };
  }

  cancel(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'done' || job.status === 'failed') return;
    this.#fail(job, new BridgeError('cancelled', 'client went away', 499));
  }

  // ---------- Gemini side ----------

  // Long-poll for the job assigned to this worker. Repeated calls return the same job.
  // A next_job call was dropped by the caller (Gemini, the OAuth proxy or the tunnel) after waitedS
  // seconds while the bridge was still waiting. Keep later long-polls under that.
  noteEarlyClose(waitedS: number): void {
    const limit = Math.min(this.cfg.maxWaitS, this.waitCapS ?? Infinity);
    if (waitedS < 5 || waitedS >= limit) return;
    this.waitCapS = Math.max(10, Math.floor(waitedS) - 5);
    this.log('wait_cap', { dropped_after_s: Math.round(waitedS), now_s: this.waitCapS });
  }

  async nextJob(
    workerId: string,
    waitS: number = this.cfg.maxWaitS,
    { resendFull = false }: { resendFull?: boolean } = {},
  ): Promise<NextJobReply> {
    if (!workerId || typeof workerId !== 'string') {
      throw new BridgeError('bad_worker', 'worker_id is required');
    }
    const sw = this.subWorkers.get(workerId);
    if (!sw && this.cfg.isKnownWorker && !this.cfg.isKnownWorker(workerId)) {
      throw new BridgeError(
        'unknown_worker',
        'This worker_id is not registered. Use the worker_id from the start prompt.',
      );
    }
    if (sw?.state === 'done' && !this.#jobFor(workerId)) {
      return { status: 'stop', reason: 'this sub-agent conversation has ended' };
    }
    const w = this.#touchWorker(workerId);
    w.stopped = false;
    if (sw) sw.state = 'active';
    this.#sweep();
    const maxWait = Math.min(sw ? this.cfg.subWaitS : this.cfg.maxWaitS, this.waitCapS ?? Infinity);
    const deadline = this.now() + Math.min(Math.max(waitS, 0), maxWait) * 1000;
    for (;;) {
      const spawn = sw ? null : this.#spawnNotice(w.id);
      if (spawn) return spawn;
      const job = this.#jobFor(w.id);
      if (job) {
        if (resendFull && job.payload.mode !== 'full') this.#makeFull(job);
        return this.#jobView(job, 0);
      }
      if (sw && this.#subFinished(sw) && this.now() - this.lanes.get(sw.laneId)!.lastActive >= this.cfg.subDoneWaitMs) {
        sw.state = 'done';
        return {
          status: 'stop',
          reason: 'the sub-agent conversation has ended; finish now and tell the main agent in one line',
        };
      }
      const left = deadline - this.now();
      if (left <= 0) break;
      await new Promise<void>((res) => {
        // A call the caller already gave up on may still be waiting here; each call keeps its own waiter.
        let set = this.waiters.get(w.id);
        if (!set) this.waiters.set(w.id, (set = new Set()));
        let t: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          clearTimeout(t);
          set.delete(done);
          if (set.size === 0 && this.waiters.get(w.id) === set) this.waiters.delete(w.id);
          res();
        };
        set.add(done);
        t = setTimeout(done, left);
      });
      this.#touchWorker(w.id);
    }
    const quiet = this.now() - w.lastJobAt;
    const waiting = this.#waitingFor(w.id);
    if (
      !sw &&
      this.cfg.toolWaitStopMs &&
      waiting.conversation === 'opencode_running_tools' &&
      waiting.since_s * 1000 >= this.cfg.toolWaitStopMs
    ) {
      // A long command in OpenCode: stop rather than spend steps on idle calls.
      w.stopped = true;
      return {
        status: 'stop',
        reason: `OpenCode has been running ${waiting.tools.join(', ') || 'tools'} for ${Math.round(waiting.since_s / 60)} minutes. Stop now. When it finishes, OpenCode shows a short message to paste here to go on.`,
      };
    }
    if (!sw && this.cfg.idleStopMs && quiet >= this.cfg.idleStopMs) {
      w.stopped = true;
      return {
        status: 'stop',
        reason: `no work for ${Math.round(quiet / 60000)} minutes. If OpenCode sends more later, it shows a short message to paste here to go on.`,
      };
    }
    // Kept short: every idle call is a step for the Tasks. The wait itself happens inside the call.
    return { status: 'idle', ...waiting };
  }

  getChunk(jobId: string, part: number): JobReply {
    const job = this.jobs.get(jobId);
    if (!job) throw new BridgeError('unknown_job', `no job ${jobId}`, 404);
    if (job.status !== 'assigned') throw new BridgeError('job_closed', `job ${jobId} is ${job.status}`, 409);
    return this.#jobView(job, part);
  }

  submitResult({ job_id, content = '', tool_calls = [], finish_reason }: SubmitInput): SubmitResultResponseJson {
    const job = this.jobs.get(job_id);
    if (!job) throw new BridgeError('unknown_job', `no job ${job_id}`, 404);
    if (job.status === 'done') return { accepted: true, duplicate: true };
    if (job.status !== 'assigned') {
      return { accepted: false, reason: `job is ${job.status}; nothing to do, call ${this.tools.nextJob} again` };
    }
    if (finish_reason === 'tool_calls' && !tool_calls.length) {
      throw new BridgeError('missing_tool_calls', 'Send the requested tools in tool_calls for this same job_id.');
    }
    const names = new Set(job.tools.map((t) => t.name));
    const calls: ResultToolCall[] = [];
    for (const tc of tool_calls ?? []) {
      const name = tc.name ?? tc.function?.name;
      if (!name || !names.has(name)) {
        throw new BridgeError('unknown_tool', `tool "${name}" is not in this job's tools: ${[...names].join(', ')}`);
      }
      let args = tc.arguments ?? tc.function?.arguments ?? {};
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          throw new BridgeError('bad_arguments', `arguments for "${name}" are not valid JSON`);
        }
      }
      calls.push({ id: 'call_' + randomBytes(9).toString('hex'), name, arguments: JSON.stringify(args) });
    }
    const result: JobResult = {
      content: typeof content === 'string' ? content : String(content ?? ''),
      tool_calls: calls,
      finish_reason: calls.length > 0 ? 'tool_calls' : finish_reason === 'length' ? 'length' : 'stop',
    };
    job.status = 'done';
    job.result = result;
    clearTimeout(job.timer);
    const w = job.workerId ? this.workers.get(job.workerId) : undefined;
    if (w) w.lastJobAt = this.now();
    const lane = job.laneId ? this.lanes.get(job.laneId) : null;
    if (lane) {
      lane.lastToolNames = calls.map((c) => c.name);
      const assistant: ChatMessage = { role: 'assistant', content: result.content.trim() };
      if (calls.length)
        assistant.tool_calls = calls.map((c) => ({ ...c, arguments: stableStringify(JSON.parse(c.arguments)) }));
      const history = assistant.content || calls.length ? [...job.convo, assistant] : [...job.convo];
      lane.hashes = chainHashes(history);
      lane.sentLen = history.length;
      lane.sentHash = lane.hashes.at(-1) ?? null;
      lane.systemHash = job.systemHash;
      lane.toolsHash = job.toolsHash;
      lane.busy = false;
      lane.awaitingTools = calls.length > 0;
      lane.lastActive = this.now();
    }
    this.log('result', { job: job.id, lane: job.laneId, worker: job.workerId, tool_calls: calls.length });
    this.#emit('job_done', { job_id: job.id, worker_id: job.workerId, lane_id: job.laneId, tool_calls: calls.length });
    job.resolve(result);
    this.#forget(job);
    return { accepted: true };
  }

  // Unbind a worker from its conversation. If the conversation comes back, it starts over
  // in full on a new Tasks with a new id (or an idle worker if reuseIdle is enabled).
  release(workerId: string): { released: boolean; reason?: string } {
    const w = this.workers.get(workerId);
    if (!w || !w.laneId) return { released: false };
    const lane = this.lanes.get(w.laneId);
    if (lane?.busy) return { released: false, reason: 'a job is in progress on this worker' };
    this.#dropLane(w.laneId);
    this.log('released', { worker: workerId });
    this.#emit('worker_released', { worker_id: workerId });
    return { released: true };
  }

  state(): BrokerState {
    this.#sweep();
    return {
      subagents: [...this.subWorkers.values()].map((sw) => ({
        id: sw.id,
        parent_worker: sw.parentWorkerId,
        lane: sw.laneId,
        state: sw.state,
      })),
      workers: [...this.workers.values()].map((w) => ({
        id: w.id,
        lane: w.laneId,
        last_seen_s_ago: Math.round((this.now() - w.lastSeen) / 1000),
        stale: this.#isStale(w),
        waiting_jobs: [...this.jobs.values()].filter(
          (j) => j.workerId === w.id && j.status === 'assigned' && !j.fetchedAt,
        ).length,
      })),
      lanes: [...this.lanes.values()].map((l) => ({
        id: l.id,
        worker: l.workerId,
        session: l.sessionId ?? null,
        subagent_of: l.parentLaneId ?? null,
        sent_len: l.sentLen,
        busy: l.busy,
        idle_s: Math.round((this.now() - l.lastActive) / 1000),
      })),
      waiting_for_new_tasks: [...this.minted],
      open_jobs: [...this.jobs.values()].filter((j) => j.status === 'queued' || j.status === 'assigned').length,
    };
  }

  // ---------- internals ----------

  #emit(type: BrokerEventType, payload: Record<string, unknown>): void {
    try {
      this.onEvent(type, payload);
    } catch {
      /* listener errors must not disrupt broker transitions */
    }
  }

  #newLane({
    sessionId = null,
    parentLaneId = null,
  }: { sessionId?: string | null; parentLaneId?: string | null } = {}): Lane {
    const lane: Lane = {
      id: 'lane_' + randomUUID().slice(0, 8),
      sessionId,
      parentLaneId,
      awaitingTools: false,
      workerId: null,
      hashes: [],
      sentLen: 0,
      sentHash: null,
      systemHash: null,
      toolsHash: null,
      busy: false,
      dirty: false,
      lastActive: this.now(),
    };
    this.lanes.set(lane.id, lane);
    return lane;
  }

  #laneBySession(sessionId: string | null): Lane | null {
    if (!sessionId) return null;
    for (const lane of this.lanes.values()) if (lane.sessionId === sessionId) return lane;
    return null;
  }

  // Lanes a request without a known session may match by content: main lanes of other
  // clients (no session id) or of the same session.
  #matchable(lane: Lane, sessionId: string | null): boolean {
    return !lane.parentLaneId && (!lane.sessionId || lane.sessionId === sessionId);
  }

  // A request continues a lane when its first sentLen messages hash to what we sent last time.
  // The lane keeps its worker even if that Tasks is paused: the job waits for it to come back.
  #continues(lane: Lane, hashes: string[]): boolean {
    if (lane.busy || lane.dirty || !lane.workerId || lane.sentLen === 0) return false;
    if (hashes.length <= lane.sentLen) return false;
    return hashes[lane.sentLen - 1] === lane.sentHash;
  }

  #findContinuation(hashes: string[], sessionId: string | null = null): Lane | null {
    for (const lane of this.lanes.values()) {
      if (this.#matchable(lane, sessionId) && this.#continues(lane, hashes)) return lane;
    }
    return null;
  }

  // The same conversation after an undo, edit, cancel or manual compaction:
  // it shares at least the first two messages (user + reply) with a lane.
  #findRewound(hashes: string[], sessionId: string | null = null): Lane | null {
    let best: Lane | null = null;
    let bestLen = 1;
    for (const lane of this.lanes.values()) {
      if (lane.busy || !lane.workerId || !this.#matchable(lane, sessionId)) continue;
      let k = 0;
      while (k < hashes.length && k < lane.hashes.length && hashes[k] === lane.hashes[k]) k++;
      if (k > bestLen) {
        best = lane;
        bestLen = k;
      }
    }
    return best;
  }

  #findIdleWorker(): WorkerState | null {
    let best: WorkerState | null = null;
    let bestWaiting = false;
    for (const w of this.workers.values()) {
      if (this.#isStale(w)) continue;
      if (this.#jobFor(w.id)) continue;
      if (this.#workerInUse(w.id)) continue;
      const isWaiting = this.waiters.has(w.id);
      if (!best || (isWaiting && !bestWaiting) || (isWaiting === bestWaiting && w.lastSeen > best.lastSeen)) {
        best = w;
        bestWaiting = isWaiting;
      }
    }
    return best;
  }

  // A worker is in use while any of its conversations has a job running, or its conversation
  // is waiting for OpenCode to run tools (a sub-agent may still be working) and was active recently.
  #workerInUse(workerId: string): boolean {
    if (this.subWorkers.has(workerId)) return true; // never reused for another conversation
    for (const lane of this.lanes.values()) {
      const owner = lane.parentLaneId ? this.subWorkers.get(lane.workerId ?? '')?.parentWorkerId : lane.workerId;
      if (owner !== workerId) continue;
      if (lane.busy) return true;
      if (lane.awaitingTools && this.now() - lane.lastActive < this.cfg.jobTimeoutMs) return true;
      if (lane.parentLaneId && this.now() - lane.lastActive < this.cfg.jobTimeoutMs) return true;
      // A conversation that was active a short while ago may come back any moment (often from
      // another OpenCode window running at the same time). Taking its Tasks would make the two
      // conversations push each other out with a full resend at every switch.
      if (this.now() - lane.lastActive < this.cfg.reuseQuietMs) return true;
    }
    return false;
  }

  // For the log: why a known conversation could not continue with a delta.
  #whyFull(lane: Lane, hashes: string[], convo: ChatMessage[]): Record<string, unknown> {
    const base = { lane: lane.id, sent: lane.sentLen, now: convo.length };
    if (lane.busy) return { ...base, reason: 'previous request still running' };
    if (lane.dirty) return { ...base, reason: 'previous job failed' };
    let i = 0;
    while (i < lane.sentLen && i < hashes.length && hashes[i] === lane.hashes[i]) i++;
    if (i >= lane.sentLen) return { ...base, reason: 'unknown' };
    if (hashes.length < lane.sentLen && i === hashes.length)
      return { ...base, reason: 'conversation got shorter (undo)' };
    return { ...base, reason: 'an earlier message changed', first_changed: i, role: convo[i]?.role ?? null };
  }

  #needsResume(workerId: string | null): boolean {
    if (!workerId) return false;
    const sw = this.subWorkers.get(workerId);
    if (sw && sw.state === 'active' && !this.#subStale(sw)) return false;
    const w = this.workers.get(sw ? sw.parentWorkerId : workerId);
    return Boolean(w && (w.stopped || this.#isStale(w)));
  }

  #subStale(sw: SubWorker): boolean {
    const w = this.workers.get(sw.id);
    return !w || this.#isStale(w);
  }

  // The sub-agent's conversation reached a final answer and nothing is pending for it.
  #subFinished(sw: SubWorker): boolean {
    const lane = this.lanes.get(sw.laneId);
    if (!lane) return true;
    return !lane.busy && !lane.awaitingTools && lane.sentLen > 0 && !this.#jobFor(sw.id);
  }

  // Asks the parent Tasks to start a sub-agent for a sub-agent conversation that has a job waiting
  // and no live sub-agent: never started, not started in time, or gone quiet.
  #spawnNotice(parentWorkerId: string): StartSubagentReply | null {
    for (const sw of this.subWorkers.values()) {
      if (sw.parentWorkerId !== parentWorkerId) continue;
      const job = this.#jobFor(sw.id);
      if (!job) continue;
      const due =
        sw.state === 'pending' ||
        (sw.state === 'notified' && this.now() - sw.notifiedAt >= this.cfg.respawnMs) ||
        (sw.state === 'active' && this.#subStale(sw));
      if (!due) continue;
      if (sw.state !== 'pending' && job.payload.mode !== 'full') this.#makeFull(job); // a new sub-agent starts empty
      sw.state = 'notified';
      sw.notifiedAt = this.now();
      const lane = this.lanes.get(sw.laneId);
      this.log('subagent', { worker: sw.id, parent: parentWorkerId, event: 'start_requested' });
      this.#emit('subagent_requested', { worker_id: sw.id, parent_worker_id: parentWorkerId, lane_id: sw.laneId });
      return {
        status: 'start_subagent',
        subagent_worker_id: sw.id,
        conversation_id: sw.laneId,
        parent_conversation_id: lane?.parentLaneId ?? null,
        subagent_prompt: this.cfg.subagentPrompt ? this.cfg.subagentPrompt(sw.id) : `Use worker_id ${sw.id}.`,
      };
    }
    return null;
  }

  // Why a worker is idle, so it can tell a long wait for OpenCode from a finished turn.
  #waitingFor(workerId: string): WaitingFor {
    for (const lane of this.lanes.values()) {
      if (lane.workerId !== workerId) continue;
      const since = Math.round((this.now() - lane.lastActive) / 1000);
      if (lane.awaitingTools) {
        return { conversation: 'opencode_running_tools', tools: lane.lastToolNames ?? [], since_s: since };
      }
      if (lane.sentLen > 0) return { conversation: 'waiting_for_user', since_s: since };
    }
    return { conversation: 'none' };
  }

  // Rebuild a queued delta job as a full one (the Tasks lost the conversation, or a new sub-agent).
  #makeFull(job: Job): void {
    job.payload = {
      mode: 'full',
      client_system: job.system,
      messages: job.convo,
      tools: job.tools,
      ...(job.payload.use_swarm ? { use_swarm: true } : {}),
      ...(job.payload.subagent ? { subagent: job.payload.subagent } : {}),
    };
    this.#trimOldToolOutputs(job.payload);
    job.chunks = null;
    job.fetchedAt = null;
    this.#encodeChunks(job);
  }

  // In a full resend, long tool outputs from earlier turns are cut to their start and end.
  // The Tasks saw them before; it can run the tool again if it needs the middle.
  #trimOldToolOutputs(payload: JobPayload): void {
    const max = this.cfg.trimToolChars;
    if (!max || !Array.isArray(payload.messages)) return;
    const keepFrom = payload.messages.length - this.cfg.trimKeepRecent;
    const side = Math.floor(max / 3);
    payload.messages = payload.messages.map((m, i) => {
      if (i >= keepFrom || m.role !== 'tool' || typeof m.content !== 'string' || m.content.length <= max) return m;
      const cut = m.content.length - 2 * side;
      return {
        ...m,
        content: `${m.content.slice(0, side)}\n[... the bridge left out ${cut} characters of this older tool output; run the tool again if you need them ...]\n${m.content.slice(-side)}`,
      };
    });
  }

  #touchWorker(id: string): WorkerState {
    let w = this.workers.get(id);
    if (!w) {
      w = { id, lastSeen: this.now(), lastJobAt: this.now(), laneId: null };
      // A minted worker may already have a conversation waiting for it.
      for (const lane of this.lanes.values()) if (lane.workerId === id && !lane.parentLaneId) w.laneId = lane.id;
      this.workers.set(id, w);
      this.minted.delete(id);
      this.log('worker', { worker: id, event: 'joined' });
      this.#emit('worker_joined', { worker_id: id, lane_id: w.laneId, busy: Boolean(this.#jobFor(id)) });
    }
    w.lastSeen = this.now();
    return w;
  }

  #isStale(w: WorkerState): boolean {
    return this.now() - w.lastSeen > this.cfg.workerStaleMs;
  }

  #dispatch(job: Job): void {
    let minted = false;
    if (!job.workerId) {
      const idle = this.cfg.reuseIdle ? this.#findIdleWorker() : null;
      if (idle) {
        if (idle.laneId) this.#dropLane(idle.laneId);
        job.workerId = idle.id;
      } else {
        const id = this.cfg.mintWorker();
        this.minted.add(id);
        job.workerId = id;
        minted = true;
      }
    }
    this.#assign(job, job.workerId);
    const sw = this.subWorkers.get(job.workerId);
    if (sw) this.#wake(sw.parentWorkerId); // the parent may need to start the sub-agent
    if (minted) {
      this.#emit('worker_minted', { worker_id: job.workerId, lane_id: job.laneId, job_id: job.id });
    }
    this.#emit('job_queued', {
      job_id: job.id,
      worker_id: job.workerId,
      lane_id: job.laneId,
      mode: job.mode,
      payload_mode: job.payload.mode,
      waiting_for_new_tasks: this.minted.has(job.workerId),
    });
  }

  #assign(job: Job, workerId: string): void {
    job.workerId = workerId;
    job.status = 'assigned';
    const w = this.workers.get(workerId);
    if (job.laneId) {
      const lane = this.lanes.get(job.laneId)!;
      lane.workerId = workerId;
      if (w && !lane.parentLaneId) w.laneId = lane.id;
    }
    this.#wake(workerId);
  }

  #wake(workerId: string): void {
    // Copied: each done() removes itself from the set.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const done of [...(this.waiters.get(workerId) ?? [])]) done();
  }

  #jobFor(workerId: string): Job | null {
    for (const j of this.jobs.values()) {
      if (j.workerId === workerId && j.status === 'assigned') return j;
    }
    return null;
  }

  #encodeChunks(job: Job): void {
    const text = stableStringify(job.payload);
    if (text.length <= this.cfg.chunkChars) return;
    job.chunks = [];
    for (let i = 0; i < text.length; i += this.cfg.chunkChars) job.chunks.push(text.slice(i, i + this.cfg.chunkChars));
    // Where the newest message starts, so the Tasks can check it read up to there.
    const list = job.payload.messages ?? job.payload.messages_delta ?? [];
    const last = list.at(-1);
    job.latest = null;
    if (last) {
      const at = text.lastIndexOf(stableStringify(last));
      job.latest = { latest_role: last.role, ...(at >= 0 ? { tail_part: Math.floor(at / this.cfg.chunkChars) } : {}) };
    }
  }

  #jobView(job: Job, part: number): JobReply {
    if (!job.fetchedAt) job.fetchedAt = this.now();
    const head = { status: 'job' as const, job_id: job.id, conversation_id: job.laneId, request_mode: job.mode };
    if (!job.chunks) return { ...head, ...job.payload };
    if (!Number.isInteger(part) || part < 0 || part >= job.chunks.length) {
      throw new BridgeError('bad_part', `part must be 0..${job.chunks.length - 1}`);
    }
    return {
      ...head,
      payload_mode: job.payload.mode,
      ...job.latest,
      part,
      parts: job.chunks.length,
      payload_json_part: job.chunks[part],
      note:
        part + 1 < job.chunks.length
          ? `call ${this.tools.getJobChunk} with part ${part + 1}; join the parts in order and parse as JSON`
          : 'last part',
    };
  }

  #expire(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'done') return;
    this.#fail(job, new BridgeError('timeout', 'Gemini did not answer in time', 504));
  }

  #fail(job: Job, err: BridgeError): void {
    job.status = 'failed';
    clearTimeout(job.timer);
    const lane = this.lanes.get(job.laneId);
    if (lane) {
      lane.busy = false;
      if (lane.workerId && this.minted.has(lane.workerId)) {
        // Its Tasks was never opened: forget the conversation; a retry gets a new id.
        this.minted.delete(lane.workerId);
        this.#dropLane(lane.id);
      } else if (lane.workerId) {
        // Not fetched: the Tasks never saw it, so the next delta from sentLen is still right.
        // Fetched: the next delta repeats these messages and says the reply to this job was dropped.
        if (job.fetchedAt) lane.cancelledJob = job.id;
      } else {
        this.#dropLane(lane.id);
      }
    }
    this.log('failed', { job: job.id, code: err.code });
    this.#emit('job_failed', { job_id: job.id, worker_id: job.workerId, lane_id: job.laneId, code: err.code });
    job.reject(err);
    this.#forget(job);
  }

  #dropLane(laneId: string | null): void {
    if (!laneId) return;
    const lane = this.lanes.get(laneId);
    if (!lane) return;
    // Copied: #dropLane removes lanes from the map while this loops.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const child of [...this.lanes.values()]) if (child.parentLaneId === laneId) this.#dropLane(child.id);
    if (lane.workerId && this.subWorkers.get(lane.workerId)?.laneId === laneId) this.subWorkers.delete(lane.workerId);
    const w = lane.workerId ? this.workers.get(lane.workerId) : null;
    if (w && w.laneId === laneId) w.laneId = null;
    this.lanes.delete(laneId);
  }

  #forget(job: Job): void {
    // Keep finished jobs briefly so duplicate submits are recognised.
    const t = setTimeout(() => this.jobs.delete(job.id), 10 * 60 * 1000);
    t.unref?.();
  }

  #sweep(): void {
    // Lanes are never moved to another worker automatically; see release().
  }
}
