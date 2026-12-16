/** @jsxImportSource @opentui/solid */
import { spawn } from 'node:child_process';
import { Plugin } from '@opencode/plugin/tui';
import { createMemo, createSignal } from 'solid-js';

interface WaitingWorker {
  worker_id: string;
  prompt?: string;
}

interface ActiveWorker {
  worker_id: string;
  busy: boolean;
  job_id?: string;
}

interface BridgeEventPayload {
  type?: string;
  worker_id?: string;
  prompt?: string;
  busy?: boolean;
  job_id?: string;
  waiting_for_new_tasks?: boolean;
  waiting?: WaitingWorker[];
  active?: ActiveWorker[];
  latest_prompt?: string | null;
  latest_worker_id?: string | null;
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

function runClipboardCommand(cmd: string, args: string[], text: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
      child.stdin.end(text, 'utf8');
    } catch {
      resolve(false);
    }
  });
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  if (process.platform === 'win32') {
    return runClipboardCommand(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-Command',
        '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); Set-Clipboard -Value ([Console]::In.ReadToEnd())',
      ],
      text,
    );
  }

  if (process.platform === 'darwin') {
    return runClipboardCommand('pbcopy', [], text);
  }

  if (process.env.WAYLAND_DISPLAY) {
    if (await runClipboardCommand('wl-copy', [], text)) return true;
  }
  if (await runClipboardCommand('xclip', ['-selection', 'clipboard'], text)) return true;
  return runClipboardCommand('wl-copy', [], text);
}

export default Plugin.define({
  id: 'gemini-task-bridge.tui',
  setup(context) {
    const rawUrl =
      (typeof context.options?.url === 'string' && context.options.url) ||
      process.env.GEMINI_BRIDGE_URL ||
      'http://127.0.0.1:8790';
    const bridgeUrl = rawUrl.replace(/\/+$/, '');

    const [connected, setConnected] = createSignal(false);
    const [waitingWorkers, setWaitingWorkers] = createSignal<WaitingWorker[]>([]);
    const [activeWorkers, setActiveWorkers] = createSignal<ActiveWorker[]>([]);
    const [latestPrompt, setLatestPrompt] = createSignal<string | null>(null);
    const [latestWorkerId, setLatestWorkerId] = createSignal<string | null>(null);

    let disposed = false;
    let activeAbort: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const handleSseEvent = (eventName: string, rawData: string) => {
      let data: BridgeEventPayload;
      try {
        data = JSON.parse(rawData) as BridgeEventPayload;
      } catch {
        return;
      }

      const kind = eventName && eventName !== 'message' ? eventName : (data.type ?? '');

      switch (kind) {
        case 'snapshot':
        case 'state': {
          if (Array.isArray(data.waiting)) setWaitingWorkers(data.waiting);
          if (Array.isArray(data.active)) setActiveWorkers(data.active);
          if (data.latest_prompt !== undefined) setLatestPrompt(data.latest_prompt);
          if (data.latest_worker_id !== undefined) setLatestWorkerId(data.latest_worker_id);
          break;
        }

        case 'worker_minted': {
          const workerId = data.worker_id;
          if (!workerId) break;
          const prompt = data.prompt ?? '';

          setWaitingWorkers((prev) => [
            ...prev.filter((w) => w.worker_id !== workerId),
            { worker_id: workerId, prompt },
          ]);
          setLatestWorkerId(workerId);
          if (prompt) setLatestPrompt(prompt);

          void copyToClipboard(prompt).then((copied) => {
            if (disposed) return;
            context.ui.toast.show({
              title: 'Gemini Tasks 待機中',
              message: copied
                ? `worker_id: ${workerId} (クリップボードにコピー済み)`
                : `worker_id: ${workerId} (/bridge でコピーできます)`,
              variant: 'warning',
              duration: 10000,
            });
          });
          break;
        }

        case 'resume_needed': {
          const workerId = data.worker_id;
          const line = data.resume_line ?? '';
          if (!workerId || !line) break;
          void copyToClipboard(line).then((copied) => {
            if (disposed) return;
            context.ui.toast.show({
              title: 'Gemini Tasks が止まっています',
              message: copied
                ? `worker_id: ${workerId} の Tasks に貼る再開の1行をコピーしました`
                : `worker_id: ${workerId} の Tasks に、返答の先頭に出した1行を送ってください`,
              variant: 'warning',
              duration: 10000,
            });
          });
          break;
        }

        case 'worker_joined': {
          const workerId = data.worker_id;
          if (!workerId) break;
          setWaitingWorkers((prev) => prev.filter((w) => w.worker_id !== workerId));
          setActiveWorkers((prev) => [
            ...prev.filter((w) => w.worker_id !== workerId),
            { worker_id: workerId, busy: Boolean(data.busy), job_id: data.job_id },
          ]);
          setLatestWorkerId(workerId);
          break;
        }

        case 'job_queued': {
          const workerId = data.worker_id;
          if (!workerId || data.waiting_for_new_tasks) break;
          setActiveWorkers((prev) => {
            const exists = prev.some((w) => w.worker_id === workerId);
            if (!exists) return [...prev, { worker_id: workerId, busy: true, job_id: data.job_id }];
            return prev.map((w) => (w.worker_id === workerId ? { ...w, busy: true, job_id: data.job_id } : w));
          });
          break;
        }

        case 'job_done':
        case 'job_failed': {
          const workerId = data.worker_id;
          if (!workerId) break;
          setWaitingWorkers((prev) => prev.filter((w) => w.worker_id !== workerId));
          setActiveWorkers((prev) =>
            prev.map((w) => (w.worker_id === workerId ? { ...w, busy: false, job_id: undefined } : w)),
          );
          break;
        }

        case 'worker_released': {
          const workerId = data.worker_id;
          if (!workerId) break;
          setWaitingWorkers((prev) => prev.filter((w) => w.worker_id !== workerId));
          setActiveWorkers((prev) =>
            prev.map((w) => (w.worker_id === workerId ? { ...w, busy: false, job_id: undefined } : w)),
          );
          break;
        }
      }
    };

    const connectSse = async (delayMs = 1000) => {
      if (disposed) return;

      const controller = new AbortController();
      activeAbort = controller;

      try {
        const res = await fetch(`${bridgeUrl}/admin/events`, {
          headers: { Accept: 'text/event-stream' },
          signal: controller.signal,
        });

        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status}`);
        }

        setConnected(true);
        delayMs = 1000;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = 'message';
        let dataLines: string[] = [];

        const flushFrame = () => {
          if (dataLines.length > 0) {
            handleSseEvent(currentEvent, dataLines.join('\n'));
          }
          currentEvent = 'message';
          dataLines = [];
        };

        // disposed is set by the cleanup below while reader.read() waits.
        // oxlint-disable-next-line no-unmodified-loop-condition
        while (!disposed) {
          const { value, done } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (line === '') {
              flushFrame();
            } else if (line.startsWith(':')) {
              continue;
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
      } catch {
        // Reconnect loop handles retry while plugin is mounted.
      } finally {
        if (activeAbort === controller) activeAbort = null;
        if (!disposed) {
          setConnected(false);
          setWaitingWorkers([]);
          setActiveWorkers([]);
          const nextDelay = Math.min(delayMs * 2, 10000);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            void connectSse(nextDelay);
          }, delayMs);
        }
      }
    };

    void connectSse();

    const statusView = createMemo(() => {
      if (!connected()) {
        return {
          text: 'Bridge: off',
          color: context.theme.text.muted,
          bold: false,
        };
      }

      const waiting = waitingWorkers();
      if (waiting.length > 0) {
        const target = waiting[waiting.length - 1];
        return {
          text: `Bridge: PASTE ${shortId(target.worker_id)}`,
          color: context.theme.text.feedback?.warning?.base ?? context.theme.text.base,
          bold: true,
        };
      }

      const active = activeWorkers();
      const busyWorker = active.find((w) => w.busy);
      if (busyWorker) {
        return {
          text: `Bridge: busy ${shortId(busyWorker.worker_id)}`,
          color: context.theme.text.base,
          bold: false,
        };
      }

      if (active.length > 0) {
        return {
          text: `Bridge: ready ${shortId(active[0].worker_id)}`,
          color: context.theme.text.feedback?.success?.base ?? context.theme.text.base,
          bold: false,
        };
      }

      return {
        text: 'Bridge: idle',
        color: context.theme.text.muted,
        bold: false,
      };
    });

    const unregisterSlot = context.ui.slot({
      append: 'prompt.footer.status',
      render: () => {
        const view = statusView();
        return <text fg={view.color}>{view.bold ? <b>{view.text}</b> : view.text}</text>;
      },
    });

    context.keymap.layer(() => ({
      mode: 'global',
      commands: [
        {
          id: 'gemini-bridge.status',
          title: 'Gemini Bridge: Status & Copy Start Prompt',
          group: 'Gemini Bridge',
          palette: true,
          slash: { name: 'bridge' },
          run: async () => {
            let prompt = latestPrompt();
            let workerId = latestWorkerId();

            if (!prompt && connected()) {
              try {
                const res = await fetch(`${bridgeUrl}/admin/prompt`);
                if (res.ok) {
                  const json = (await res.json()) as { worker_id?: string; prompt?: string };
                  if (json.prompt) {
                    prompt = json.prompt;
                    setLatestPrompt(prompt);
                  }
                  if (json.worker_id) {
                    workerId = json.worker_id;
                    setLatestWorkerId(workerId);
                  }
                }
              } catch {
                // ignore
              }
            }

            const copied = prompt ? await copyToClipboard(prompt) : false;
            const waiting = waitingWorkers();
            const active = activeWorkers();
            const lines = [
              `URL: ${bridgeUrl}`,
              `Connection: ${connected() ? 'connected' : 'offline'}`,
              `Waiting: ${waiting.length > 0 ? waiting.map((w) => w.worker_id).join(', ') : 'none'}`,
              `Active: ${
                active.length > 0
                  ? active.map((w) => `${w.worker_id} (${w.busy ? 'busy' : 'ready'})`).join(', ')
                  : 'none'
              }`,
              prompt
                ? copied
                  ? `開始プロンプトをクリップボードにコピーしました (${workerId ?? ''})`
                  : '開始プロンプトのコピーに失敗しました'
                : 'まだ開始プロンプトが発行されていません',
            ];

            await context.ui.dialog.alert({
              title: 'Gemini Task Bridge',
              message: lines.join('\n'),
            });
          },
        },
        {
          id: 'gemini-bridge.release',
          title: 'Gemini Bridge: Release Active Worker',
          group: 'Gemini Bridge',
          palette: true,
          slash: { name: 'bridge-release', arguments: true },
          run: async (input) => {
            const explicitId = typeof input === 'string' ? input.trim() : '';
            const targetId =
              explicitId || activeWorkers()[0]?.worker_id || waitingWorkers()[0]?.worker_id || latestWorkerId();

            if (!targetId) {
              context.ui.toast.show({
                title: 'Gemini Bridge',
                message: '解放対象の worker が見つかりません',
                variant: 'warning',
                duration: 4000,
              });
              return;
            }

            try {
              const res = await fetch(`${bridgeUrl}/admin/release?worker=${encodeURIComponent(targetId)}`, {
                method: 'POST',
              });
              if (!res.ok) throw new Error(`HTTP ${res.status}`);

              context.ui.toast.show({
                title: 'Gemini Bridge',
                message: `worker ${shortId(targetId)} を解放しました`,
                variant: 'success',
                duration: 4000,
              });
            } catch (err) {
              context.ui.toast.show({
                title: 'Gemini Bridge',
                message: `解放に失敗しました (${targetId}): ${err instanceof Error ? err.message : String(err)}`,
                variant: 'error',
                duration: 5000,
              });
            }
          },
        },
      ],
    }));

    return () => {
      disposed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      activeAbort?.abort();
      activeAbort = null;
      unregisterSlot?.();
    };
  },
});
