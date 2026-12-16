// MCP endpoint that Tasks in Gemini calls (behind an OAuth proxy + Tailscale Funnel).
import http from 'node:http';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { BridgeError } from './broker.ts';
import type { Broker, LogFn } from './broker.ts';
import { toolNames } from './tools.ts';

function asText(obj: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }] };
}

function asError(err: unknown): CallToolResult {
  const msg = err instanceof BridgeError ? `${err.code}: ${err.message}` : String((err as Error)?.message ?? err);
  return { content: [{ type: 'text', text: msg }], isError: true };
}

// The tools' arguments: NextJobRequest, GetJobChunkRequest and SubmitResultRequest in job.proto.
// test/mcp-input.test.ts checks that their field names match the proto messages.
export const nextJobInput = {
  worker_id: z.string().min(1).max(64).describe('The worker_id given in the start prompt (a UUID)'),
  wait_s: z
    .number()
    .int()
    .min(0)
    .max(900)
    .optional()
    .describe('Seconds to wait for a job; the bridge caps it at its own limit'),
  resend_full: z.boolean().optional().describe('true: send the job in full even if it continues a conversation'),
};

export const getJobChunkInput = {
  job_id: z.string(),
  part: z.number().int().min(0),
};

export const submitResultInput = {
  job_id: z.string(),
  content: z.string().optional().describe('Final answer or text accompanying tool_calls'),
  tool_calls: z
    .array(
      z.object({
        name: z.string().describe('A tool name listed in the job'),
        arguments: z.union([z.record(z.string(), z.any()), z.string()]).describe('Arguments as a JSON object'),
      }),
    )
    .optional(),
  finish_reason: z
    .enum(['stop', 'tool_calls', 'length'])
    .describe(
      'Use tool_calls with actual calls for work OpenCode must do. Use stop only for a final answer, never a progress update.',
    ),
};

// The tools' arguments and replies are the messages in proto/gemini_task_bridge/v1/job.proto.
// inputSchema stays zod, not the proto schema, because the MCP SDK takes only zod here.
export function buildMcpServer(broker: Broker, { deviceName = '' }: { deviceName?: string } = {}): McpServer {
  const t = toolNames(deviceName);
  const prefix = t.device ? `[device: ${t.device}] ` : '';
  const server = new McpServer({ name: t.device ? `task-bridge-${t.device}` : 'task-bridge', version: '0.1.0' });

  server.registerTool(
    t.nextJob,
    {
      title: t.device ? `Read the next job (${t.device})` : 'Read the next job',
      description:
        `${prefix}Reads the job that the bridge has assigned to this worker, waiting up to wait_s seconds for one. ` +
        'Returns status "job" with the conversation data, "idle" with what the conversation waits for (call again right away), ' +
        '"start_subagent" with a prompt for a new sub-agent of this task, or "stop". ' +
        `Calling it again before ${t.submitResult} returns the same job. ` +
        'It records inside the bridge that this worker is active and which job it holds; it changes nothing outside the bridge.',
      inputSchema: nextJobInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ worker_id, wait_s, resend_full }) => {
      try {
        return asText(
          await broker.nextJob(worker_id, wait_s ?? broker.cfg.maxWaitS, { resendFull: Boolean(resend_full) }),
        );
      } catch (e) {
        return asError(e);
      }
    },
  );

  server.registerTool(
    t.getJobChunk,
    {
      title: t.device ? `Read part of a large job (${t.device})` : 'Read part of a large job',
      description: `${prefix}Reads one part of a job whose data was split because it is large.`,
      inputSchema: getJobChunkInput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ job_id, part }) => {
      try {
        return asText(broker.getChunk(job_id, part));
      } catch (e) {
        return asError(e);
      }
    },
  );

  server.registerTool(
    t.submitResult,
    {
      title: t.device ? `Submit the reply for a job (${t.device})` : 'Submit the reply for a job',
      description:
        `${prefix}Stores the reply for a job and passes it to the owner's coding agent (OpenCode). ` +
        "Tool calls in the reply are run by OpenCode on the owner's computer under its own permission settings. " +
        'Submitting the same job_id twice has no further effect.',
      inputSchema: submitResultInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return asText(broker.submitResult(args));
      } catch (e) {
        return asError(e);
      }
    },
  );

  return server;
}

export function startMcpHttp(
  broker: Broker,
  {
    host = '127.0.0.1',
    port = 8030,
    path = '/mcp',
    log = () => {},
    deviceName = '',
  }: { host?: string; port?: number; path?: string; log?: LogFn; deviceName?: string } = {},
): Promise<http.Server> {
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }
    if (url.pathname !== path) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      // Stateless server: no standalone SSE stream, no sessions to delete.
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid JSON' }));
      return;
    }
    type RpcMessage = { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } } | null;
    const msgs = (Array.isArray(parsed) ? parsed : [parsed]) as RpcMessage[];
    for (const msg of msgs) {
      if (msg?.method === 'tools/call') {
        const a = msg.params?.arguments ?? {};
        log('tool_call', { tool: msg.params?.name, worker: a.worker_id, job: a.job_id, part: a.part });
      }
    }
    const nextJobName = toolNames(deviceName).nextJob;
    const isLongPoll = msgs.some((m) => m?.method === 'tools/call' && m.params?.name === nextJobName);
    const started = Date.now();
    if (isLongPoll) {
      res.on('close', () => {
        if (!res.writableFinished) broker.noteEarlyClose((Date.now() - started) / 1000);
      });
    }
    const server = buildMcpServer(broker, { deviceName });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
    } catch (e) {
      log('mcp_error', { error: String((e as Error)?.message ?? e) });
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  srv.requestTimeout = 0;
  srv.headersTimeout = 60_000;
  return new Promise((resolve) => srv.listen(port, host, () => resolve(srv)));
}
