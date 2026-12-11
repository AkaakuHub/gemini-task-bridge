// Links OpenCode conversations (lanes) to Tasks in Gemini sessions (workers).
// By default each new conversation gets a new worker id; set reuseIdle: true to reuse live idle workers.
import { randomUUID, randomBytes } from 'node:crypto';
import { chainHashes, sha256, stableStringify, splitSystem } from './hash.js';
import { toolNames } from './tools.js';

export const DEFAULTS = {
  maxWaitS: 50, // longest next_job long-poll
  jobTimeoutMs: 15 * 60 * 1000, // Gemini has this long to submit a result
  workerStaleMs: 3 * 60 * 1000, // no next_job for this long = worker gone
  idleStopMs: 30 * 60 * 1000, // tell a worker to stop after this much quiet
  chunkChars: 32 * 1024, // split job payloads larger than this
  reuseIdle: false, // reuse live idle workers for new conversations instead of minting new Tasks
};

export class BridgeError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export class Broker {
  constructor(opts = {}) {
    this.cfg = { ...DEFAULTS, ...opts };
    this.now = opts.now ?? (() => Date.now());
    this.workers = new Map(); // id -> {id, lastSeen, lastJobAt, laneId}
    this.lanes = new Map(); // id -> lane
    this.jobs = new Map(); // id -> job
    this.minted = new Set(); // worker ids issued for a conversation whose Tasks has not called next_job yet
    this.cfg.mintWorker ??= () => randomUUID();
    this.waiters = new Map(); // workerId -> () => void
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
  submitRequest({ swarm = false, messages, tools = [], sessionId = null, parentSessionId = null }) {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new BridgeError('bad_request', 'messages is empty');
    }
    const { system, convo } = splitSystem(messages);
    const toolDefs = (tools ?? []).map((t) => ({
      name: t.function?.name ?? t.name,
      description: t.function?.description ?? t.description ?? '',
      parameters: t.function?.parameters ?? t.parameters ?? {},
    }));
    const hashes = chainHashes(convo);
    const systemHash = sha256(system);
    const toolsHash = sha256(stableStringify(toolDefs));

    let payload;
    const parent = parentSessionId ? this.#laneBySession(parentSessionId) : null;
    let lane;
    if (parent && parent.workerId) {
      // A sub-agent of a conversation we know: same Tasks as the parent, always in full,
      // so the Tasks can hand the whole sub-agent conversation to one of its own sub-agents.
      lane = this.#laneBySession(sessionId);
      if (!lane || lane.parentLaneId !== parent.id) {
        if (lane) this.#dropLane(lane.id);
        lane = this.#newLane({ sessionId, parentLaneId: parent.id });
        lane.workerId = parent.workerId;
      }
      payload = { mode: 'full', client_system: system, messages: convo, tools: toolDefs };
      payload.subagent = { parent_conversation_id: parent.id };
    } else {
      const own = sessionId ? this.#laneBySession(sessionId) : null;
      lane = own ? (this.#continues(own, hashes) ? own : null) : this.#findContinuation(hashes, sessionId);
      if (lane) {
        payload = { mode: 'delta', messages_delta: convo.slice(lane.sentLen) };
        if (lane.systemHash !== systemHash) payload.system_update = system;
        if (lane.toolsHash !== toolsHash) payload.tools = toolDefs;
      } else {
        // Undo, edit or manual compaction of a known conversation: same Tasks, full resend.
        lane = (own && !own.busy ? own : null) ?? this.#findRewound(hashes, sessionId) ?? this.#newLane({ sessionId });
        if (sessionId && !lane.sessionId) lane.sessionId = sessionId;
        payload = { mode: 'full', client_system: system, messages: convo, tools: toolDefs };
      }
    }
    if (swarm) payload.use_swarm = true;
    const mode = swarm ? 'swarm' : 'task';

    const job = {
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
    };
    lane.busy = true;
    lane.dirty = false;
    lane.awaitingTools = false;
    lane.lastActive = this.now();
    let resolve, reject;
    job.promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    job.resolve = resolve;
    job.reject = reject;
    job.timer = setTimeout(() => this.#expire(job.id), this.cfg.jobTimeoutMs);

    this.jobs.set(job.id, job);
    this.#encodeChunks(job);
    this.#dispatch(job);
    this.log('request', { job: job.id, lane: job.laneId, mode, payload: payload.mode, convo: convo.length, ...(payload.subagent ? { subagent_of: payload.subagent.parent_conversation_id } : {}) });
    return {
      jobId: job.id,
      workerId: job.workerId,
      waitingForNewTasks: this.minted.has(job.workerId),
      promise: job.promise,
      cancel: () => this.cancel(job.id),
    };
  }

  cancel(jobId) {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'done' || job.status === 'failed') return;
    this.#fail(job, new BridgeError('cancelled', 'client went away', 499));
  }

  // ---------- Gemini side ----------

  // Long-poll for the job assigned to this worker. Repeated calls return the same job.
  async nextJob(workerId, waitS = this.cfg.maxWaitS) {
    if (!workerId || typeof workerId !== 'string') {
      throw new BridgeError('bad_worker', 'worker_id is required');
    }
    if (this.cfg.isKnownWorker && !this.cfg.isKnownWorker(workerId)) {
      throw new BridgeError('unknown_worker', 'This worker_id is not registered. Use the worker_id from the start prompt.');
    }
    const w = this.#touchWorker(workerId);
    this.#sweep();
    const deadline = this.now() + Math.min(Math.max(waitS, 0), this.cfg.maxWaitS) * 1000;
    for (;;) {
      const job = this.#jobFor(w.id);
      if (job) return this.#jobView(job, 0);
      const left = deadline - this.now();
      if (left <= 0) break;
      await new Promise((res) => {
        const t = setTimeout(done, left);

        function done() {
          clearTimeout(t);
          res();
        }
        this.waiters.set(w.id, done);
      });
      this.waiters.delete(w.id);
      this.#touchWorker(w.id);
    }
    const quiet = this.now() - w.lastJobAt;
    if (quiet >= this.cfg.idleStopMs) {
      return { status: 'stop', reason: `no work for ${Math.round(quiet / 60000)} minutes` };
    }
    return { status: 'idle', retry_after_s: this.#backoff(quiet) };
  }

  getChunk(jobId, part) {
    const job = this.jobs.get(jobId);
    if (!job) throw new BridgeError('unknown_job', `no job ${jobId}`, 404);
    if (job.status !== 'assigned') throw new BridgeError('job_closed', `job ${jobId} is ${job.status}`, 409);
    return this.#jobView(job, part);
  }

  submitResult({ job_id, content = '', tool_calls = [], finish_reason }) {
    const job = this.jobs.get(job_id);
    if (!job) throw new BridgeError('unknown_job', `no job ${job_id}`, 404);
    if (job.status === 'done') return { accepted: true, duplicate: true };
    if (job.status !== 'assigned') {
      return { accepted: false, reason: `job is ${job.status}; nothing to do, call ${this.tools.nextJob} again` };
    }
    const names = new Set(job.tools.map((t) => t.name));
    const calls = [];
    for (const tc of tool_calls ?? []) {
      const name = tc.name ?? tc.function?.name;
      if (!names.has(name)) {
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
    const result = {
      content: typeof content === 'string' ? content : String(content ?? ''),
      tool_calls: calls,
      finish_reason: calls.length > 0 ? 'tool_calls' : finish_reason === 'length' ? 'length' : 'stop',
    };
    job.status = 'done';
    job.result = result;
    clearTimeout(job.timer);
    const w = this.workers.get(job.workerId);
    if (w) w.lastJobAt = this.now();
    const lane = job.laneId ? this.lanes.get(job.laneId) : null;
    if (lane) {
      const assistant = { role: 'assistant', content: result.content.trim() };
      if (calls.length) assistant.tool_calls = calls.map((c) => ({ ...c, arguments: stableStringify(JSON.parse(c.arguments)) }));
      const history = assistant.content || calls.length ? [...job.convo, assistant] : [...job.convo];
      lane.hashes = chainHashes(history);
      lane.sentLen = history.length;
      lane.sentHash = lane.hashes.at(-1);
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
  release(workerId) {
    const w = this.workers.get(workerId);
    if (!w || !w.laneId) return { released: false };
    const lane = this.lanes.get(w.laneId);
    if (lane?.busy) return { released: false, reason: 'a job is in progress on this worker' };
    this.#dropLane(w.laneId);
    this.log('released', { worker: workerId });
    this.#emit('worker_released', { worker_id: workerId });
    return { released: true };
  }

  state() {
    this.#sweep();
    return {
      workers: [...this.workers.values()].map((w) => ({
        id: w.id,
        lane: w.laneId,
        last_seen_s_ago: Math.round((this.now() - w.lastSeen) / 1000),
        stale: this.#isStale(w),
        waiting_jobs: [...this.jobs.values()].filter((j) => j.workerId === w.id && j.status === 'assigned' && !j.fetchedAt).length,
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

  #emit(type, payload) {
    try {
      this.onEvent(type, payload);
    } catch {
      /* listener errors must not disrupt broker transitions */
    }
  }

  #newLane({ sessionId = null, parentLaneId = null } = {}) {
    const lane = {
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

  #laneBySession(sessionId) {
    if (!sessionId) return null;
    for (const lane of this.lanes.values()) if (lane.sessionId === sessionId) return lane;
    return null;
  }

  // Lanes a request without a known session may match by content: main lanes of other
  // clients (no session id) or of the same session.
  #matchable(lane, sessionId) {
    return !lane.parentLaneId && (!lane.sessionId || lane.sessionId === sessionId);
  }

  // A request continues a lane when its first sentLen messages hash to what we sent last time.
  // The lane keeps its worker even if that Tasks is paused: the job waits for it to come back.
  #continues(lane, hashes) {
    if (lane.busy || lane.dirty || !lane.workerId || lane.sentLen === 0) return false;
    if (hashes.length <= lane.sentLen) return false;
    return hashes[lane.sentLen - 1] === lane.sentHash;
  }

  #findContinuation(hashes, sessionId = null) {
    for (const lane of this.lanes.values()) {
      if (this.#matchable(lane, sessionId) && this.#continues(lane, hashes)) return lane;
    }
    return null;
  }

  // The same conversation after an undo, edit, cancel or manual compaction:
  // it shares at least the first two messages (user + reply) with a lane.
  #findRewound(hashes, sessionId = null) {
    let best = null;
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

  #findIdleWorker() {
    let best = null;
    let bestWaiting = false;
    for (const w of this.workers.values()) {
      if (this.#isStale(w)) continue;
      if (this.#jobFor(w.id)) continue;
      if (this.#workerInUse(w.id)) continue;
      const isWaiting = this.waiters.has(w.id);
      if (
        !best ||
        (isWaiting && !bestWaiting) ||
        (isWaiting === bestWaiting && w.lastSeen > best.lastSeen)
      ) {
        best = w;
        bestWaiting = isWaiting;
      }
    }
    return best;
  }

  // A worker is in use while any of its conversations has a job running, or its conversation
  // is waiting for OpenCode to run tools (a sub-agent may still be working) and was active recently.
  #workerInUse(workerId) {
    for (const lane of this.lanes.values()) {
      if (lane.workerId !== workerId) continue;
      if (lane.busy) return true;
      if (lane.awaitingTools && this.now() - lane.lastActive < this.cfg.jobTimeoutMs) return true;
      if (lane.parentLaneId && this.now() - lane.lastActive < this.cfg.jobTimeoutMs) return true;
    }
    return false;
  }

  #touchWorker(id) {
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

  #isStale(w) {
    return this.now() - w.lastSeen > this.cfg.workerStaleMs;
  }

  #dispatch(job) {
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

  #assign(job, workerId) {
    job.workerId = workerId;
    job.status = 'assigned';
    const w = this.workers.get(workerId);
    if (job.laneId) {
      const lane = this.lanes.get(job.laneId);
      lane.workerId = workerId;
      if (w && !lane.parentLaneId) w.laneId = lane.id;
    }
    const wake = this.waiters.get(workerId);
    if (wake) wake();
  }

  #jobFor(workerId) {
    for (const j of this.jobs.values()) {
      if (j.workerId === workerId && j.status === 'assigned') return j;
    }
    return null;
  }

  #encodeChunks(job) {
    const text = stableStringify(job.payload);
    if (text.length <= this.cfg.chunkChars) return;
    job.chunks = [];
    for (let i = 0; i < text.length; i += this.cfg.chunkChars) job.chunks.push(text.slice(i, i + this.cfg.chunkChars));
  }

  #jobView(job, part) {
    if (!job.fetchedAt) job.fetchedAt = this.now();
    const head = { status: 'job', job_id: job.id, conversation_id: job.laneId, request_mode: job.mode };
    if (!job.chunks) return { ...head, ...job.payload };
    if (!Number.isInteger(part) || part < 0 || part >= job.chunks.length) {
      throw new BridgeError('bad_part', `part must be 0..${job.chunks.length - 1}`);
    }
    return {
      ...head,
      payload_mode: job.payload.mode,
      part,
      parts: job.chunks.length,
      payload_json_part: job.chunks[part],
      note: part + 1 < job.chunks.length ? `call ${this.tools.getJobChunk} with part ${part + 1}; join the parts in order and parse as JSON` : 'last part',
    };
  }

  #backoff(quietMs) {
    if (quietMs < 60_000) return 0;
    if (quietMs < 5 * 60_000) return 10;
    if (quietMs < 10 * 60_000) return 30;
    if (quietMs < 20 * 60_000) return 60;
    return 120;
  }

  #expire(jobId) {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'done') return;
    this.#fail(job, new BridgeError('timeout', 'Gemini did not answer in time', 504));
  }

  #fail(job, err) {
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
        // The Tasks may have seen this job: next time resend in full to the same Tasks.
        lane.dirty = true;
      } else {
        this.#dropLane(lane.id);
      }
    }
    this.log('failed', { job: job.id, code: err.code });
    this.#emit('job_failed', { job_id: job.id, worker_id: job.workerId, lane_id: job.laneId, code: err.code });
    job.reject(err);
    this.#forget(job);
  }

  #dropLane(laneId) {
    const lane = this.lanes.get(laneId);
    if (!lane) return;
    for (const child of [...this.lanes.values()]) if (child.parentLaneId === laneId) this.lanes.delete(child.id);
    const w = lane.workerId ? this.workers.get(lane.workerId) : null;
    if (w && w.laneId === laneId) w.laneId = null;
    this.lanes.delete(laneId);
  }

  #forget(job) {
    // Keep finished jobs briefly so duplicate submits are recognised.
    const t = setTimeout(() => this.jobs.delete(job.id), 10 * 60 * 1000);
    t.unref?.();
  }

  #sweep() {
    // Lanes are never moved to another worker automatically; see release().
  }
}
