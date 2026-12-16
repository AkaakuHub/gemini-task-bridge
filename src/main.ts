#!/usr/bin/env node
// Starts the OpenAI-compatible endpoint for OpenCode and the MCP endpoint for Tasks in Gemini.
import { config } from 'dotenv';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { Broker } from './broker.ts';
import type { BrokerEventType } from './broker.ts';
import { startOpenAiHttp } from './openai.ts';
import { startMcpHttp } from './mcp.ts';
import { WorkerRegistry } from './workers.ts';
import { announcePrompt } from './announce.ts';
import fs from 'node:fs';
import { startPrompt, subagentPrompt } from './prompt.ts';
import { resolveDeviceName, toolNames } from './tools.ts';

config({ quiet: true });
const env = process.env;
const num = (v: string | undefined, d: number): number => (v ? Number(v) : d);

const log = (event: string, data: Record<string, unknown>): void =>
  console.log(new Date().toISOString(), event, JSON.stringify(data));

const stateDir = env.BRIDGE_STATE_DIR ?? path.join(os.homedir(), '.config', 'gemini-task-bridge');
const registry = new WorkerRegistry(path.join(stateDir, 'workers.json'));
const reuseIdle = env.BRIDGE_REUSE_IDLE !== '0';
const mention = env.BRIDGE_MENTION ?? '';
const deviceName = resolveDeviceName(env);
const mcpTools = toolNames(deviceName);
// Extra lines for the prompts, such as notes about the computer OpenCode runs on.
const promptExtra = env.BRIDGE_PROMPT_EXTRA_FILE ? fs.readFileSync(env.BRIDGE_PROMPT_EXTRA_FILE, 'utf8') : '';
const getPrompt = (id: string): string => startPrompt(id, { mention, deviceName, extra: promptExtra });

const events = new EventEmitter();
events.setMaxListeners(0);
let lastMintedWorkerId: string | null = null;

const broker = new Broker({
  isKnownWorker: (id) => registry.has(id),
  reuseIdle,
  reuseQuietMs: num(env.BRIDGE_REUSE_QUIET_S, 900) * 1000,
  deviceName,
  // Issue a worker_id and show the start prompt when a new Tasks is needed.
  mintWorker: () => {
    const id = registry.add();
    lastMintedWorkerId = id;
    log('worker', { worker: id, event: 'minted' });
    announcePrompt(id, {
      reason: 'OpenCode で新しい会話が始まりました。新しい Tasks を開いてこれを貼ってください。',
      mention,
      deviceName,
      extra: promptExtra,
    });
    return id;
  },
  onEvent: (type: BrokerEventType, payload: Record<string, unknown>) => {
    if (type === 'worker_minted') lastMintedWorkerId = payload.worker_id as string;
    events.emit('event', type, payload);
  },
  maxWaitS: num(env.BRIDGE_MAX_WAIT_S, 240),
  jobTimeoutMs: num(env.BRIDGE_JOB_TIMEOUT_S, 900) * 1000,
  workerStaleMs: num(env.BRIDGE_WORKER_STALE_S, 180) * 1000,
  idleStopMs: num(env.BRIDGE_IDLE_STOP_S, 0) * 1000,
  chunkChars: num(env.BRIDGE_CHUNK_CHARS, 32768),
  trimToolChars: num(env.BRIDGE_TRIM_TOOL_CHARS, 6000),
  toolWaitStopMs: num(env.BRIDGE_TOOL_WAIT_STOP_S, 0) * 1000,
  hideTools: (env.BRIDGE_HIDE_TOOLS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  subagentPrompt: (id: string) => subagentPrompt(id, { deviceName, extra: promptExtra }),
  log,
});

const apiPort = num(env.BRIDGE_API_PORT, 8790);
const mcpPort = num(env.BRIDGE_MCP_PORT, 8030);
await startOpenAiHttp(broker, {
  port: apiPort,
  events,
  getPrompt,
  getLastMinted: () => lastMintedWorkerId,
  deviceName,
});
await startMcpHttp(broker, { port: mcpPort, log, deviceName });
log('listening', {
  openai: `http://127.0.0.1:${apiPort}/v1`,
  mcp: `http://127.0.0.1:${mcpPort}/mcp`,
  reuseIdle,
  device: mcpTools.device || null,
  tools: [mcpTools.nextJob, mcpTools.getJobChunk, mcpTools.submitResult],
});
