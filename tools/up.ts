#!/usr/bin/env node
// One command for the PC: starts the bridge, a second OAuth proxy in front of its MCP
// endpoint, and a Tailscale Funnel on its own HTTPS port, then prints the URL to paste
// into Gemini's custom apps. Ctrl+C stops everything and turns that Funnel port off.
// `pnpm run down` only turns the Funnel port off.
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const isWin = process.platform === 'win32';
const home = os.homedir();

const funnelPort = Number(env.BRIDGE_FUNNEL_PORT ?? 8443); // Funnel allows 443, 8443, 10000
const proxyPort = Number(env.BRIDGE_PROXY_PORT ?? 8021);
const mcpPort = Number(env.BRIDGE_MCP_PORT ?? 8030);
const proxyConf = env.BRIDGE_PROXY_CONF ?? path.join(home, '.config', 'gemini-task-bridge-proxy');
const keepFunnel = env.BRIDGE_KEEP_FUNNEL === '1';

const say = (...a: unknown[]): void => console.log('[up]', ...a);
const die = (msg: string): never => {
  console.error('[up] ' + msg);
  process.exit(1);
};

function tailscaleBin() {
  if (env.TAILSCALE) return env.TAILSCALE;
  if (isWin) {
    const p = 'C:\\Program Files\\Tailscale\\tailscale.exe';
    if (spawnSync('tailscale', ['version'], { shell: false }).status !== 0 && existsSync(p)) return p;
  }
  return 'tailscale';
}
const TS = tailscaleBin();
const ts = (args: string[]) => spawnSync(TS, args, { encoding: 'utf8' });
const funnelArgs = ['funnel', '--bg', `--https=${funnelPort}`, `localhost:${proxyPort}`];

if (process.argv[2] === 'down') {
  const r = ts([...funnelArgs, 'off']);
  process.stdout.write(r.stdout ?? '');
  process.stderr.write(r.stderr ?? '');
  process.exit(r.status ?? 1);
}

if (![443, 8443, 10000].includes(funnelPort))
  die('BRIDGE_FUNNEL_PORT は 443・8443・10000 のどれかにしてください（Funnel が使えるのはこの3つだけです）。');

// 1. Tailscale host name
const st = ts(['status', '--self', '--json']);
if (st.error || st.status !== 0)
  die(
    `tailscale status が失敗しました。Tailscale が入っていてログインしているか確認してください。\n${st.stderr ?? st.error}`,
  );
let host;
try {
  host = JSON.parse(st.stdout).Self.DNSName.replace(/\.$/, '');
} catch {
  die('tailscale status からこのPCの DNSName を読めませんでした。');
}
if (!host)
  die('このPCに MagicDNS の名前がありません。Tailscale の管理画面で MagicDNS と HTTPS 証明書を有効にしてください。');
const publicHost = funnelPort === 443 ? host : `${host}:${funnelPort}`;

// 2. Make sure the Funnel port is not already serving something else (e.g. Desktop Commander on 443)
const fs = ts(['funnel', 'status', '--json']);
if (fs.status === 0 && fs.stdout.trim()) {
  try {
    type Handler = { Proxy?: string; Path?: string; Text?: string };
    const web: Record<string, { Handlers?: Record<string, Handler> }> = JSON.parse(fs.stdout).Web ?? {};
    const handlers = web[`${host}:${funnelPort}`]?.Handlers ?? {};
    const other = Object.values(handlers)
      .map((h) => h.Proxy ?? h.Path ?? h.Text ?? '')
      .find((t) => t && !t.endsWith(`:${proxyPort}`));
    if (other)
      die(
        `https://${publicHost} はすでに ${other} に向いています。BRIDGE_FUNNEL_PORT で別のポート（443・8443・10000）を選んでください。`,
      );
  } catch {
    /* unknown format: carry on */
  }
}

// 3. Proxy script and Python
function proxyScript(): string {
  const cands = [env.BRIDGE_PROXY_SCRIPT, path.join(root, 'vendor', 'mcp-auth-proxy', 'server.py')].filter(
    (p): p is string => Boolean(p),
  );
  return cands.find((p) => existsSync(p)) ?? die('OAuthプロキシの server.py が見つかりません。');
}
function python(): [string, string[]] {
  const tries: [string, string[]][] = isWin
    ? [
        ['py', ['-3']],
        ['python', []],
      ]
    : [
        ['python3', []],
        ['python', []],
      ];
  for (const [cmd, pre] of tries) {
    const r = spawnSync(cmd, [...pre, '-c', 'import sys; print(sys.version_info >= (3, 9))'], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim() === 'True') return [cmd, pre];
  }
  return die('Python 3.9 以上が見つかりません。');
}

const children: ChildProcess[] = [];
function run(
  name: string,
  cmd: string,
  args: string[],
  extraEnv: Record<string, string>,
  { inherit = false }: { inherit?: boolean } = {},
): ChildProcess {
  // The bridge writes straight to this console so its start prompts can be copied as they are.
  const c = spawn(cmd, args, {
    cwd: root,
    env: { ...env, ...extraEnv },
    stdio: inherit ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
  });
  const pipe = (s: NodeJS.ReadableStream | null, out: NodeJS.WriteStream) =>
    s?.on('data', (d: Buffer) => out.write(d.toString().replace(/^(?=.)/gm, `[${name}] `)));
  if (!inherit) {
    pipe(c.stdout, process.stdout);
    pipe(c.stderr, process.stderr);
  }
  c.on('exit', (code) => {
    if (!stopping) {
      console.error(`[up] ${name} が終了しました（${code}）。全部止めます。`);
      stop(1);
    }
  });
  children.push(c);
  return c;
}

const waitPort = (port: number, ms = 15000) =>
  new Promise<void>((resolve, reject) => {
    const until = Date.now() + ms;
    const tryOnce = () => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => (s.destroy(), resolve()));
      s.once(
        'error',
        () => (
          s.destroy(),
          Date.now() > until ? reject(new Error(`port ${port} did not open`)) : setTimeout(tryOnce, 300)
        ),
      );
    };
    tryOnce();
  });

let stopping = false;
let funnelOn = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  if (funnelOn && !keepFunnel) {
    const r = ts([...funnelArgs, 'off']);
    say(
      r.status === 0
        ? `Funnel のポート ${funnelPort} を閉じました。`
        : `Funnel を閉じられませんでした。pnpm run down を実行してください。`,
    );
  }
  for (const c of children) c.kill();
  setTimeout(() => process.exit(code), 300);
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

// 4. Start the bridge, then the proxy
run('bridge', process.execPath, ['--import', 'tsx', path.join(root, 'src', 'main.ts')], {}, { inherit: true });
await waitPort(mcpPort).catch((e) => (console.error('[up] ' + e.message), stop(1)));

mkdirSync(proxyConf, { recursive: true });
const [py, pre] = python();
run('proxy', py, [...pre, proxyScript()], {
  MCP_PROXY_HOST: '127.0.0.1',
  MCP_PROXY_PORT: String(proxyPort),
  MCP_UPSTREAM_HOST: '127.0.0.1',
  MCP_UPSTREAM_PORT: String(mcpPort),
  MCP_PROXY_CONF: proxyConf,
  MCP_PUBLIC_HOST: publicHost,
  MCP_STREAM_TIMEOUT: env.MCP_STREAM_TIMEOUT ?? '0',
  MCP_UPSTREAM_TIMEOUT: env.MCP_UPSTREAM_TIMEOUT ?? String(Number(env.BRIDGE_MAX_WAIT_S ?? 240) + 60), // next_job waits up to BRIDGE_MAX_WAIT_S
  MCP_ACCESS_TTL: env.MCP_ACCESS_TTL ?? '3600',
  MCP_REFRESH_TTL: env.MCP_REFRESH_TTL ?? String(30 * 86400),
  PYTHONUNBUFFERED: '1',
  PYTHONUTF8: '1',
});
await waitPort(proxyPort).catch((e) => (console.error('[up] ' + e.message), stop(1)));

// 5. Funnel
const fr = ts(funnelArgs);
if (fr.status === 0) {
  funnelOn = true;
} else {
  console.error(`[up] tailscale funnel が失敗しました:\n${fr.stdout}${fr.stderr}`);
  console.error(
    `[up] Funnel が無効という表示なら、出てきたリンクを開いて有効にしてから pnpm run up をやり直してください。`,
  );
  console.error(`[up] Linux では sudo tailscale set --operator=$USER が要ることがあります。`);
}

let ownerCode = '';
try {
  ownerCode = readFileSync(path.join(proxyConf, 'owner_code'), 'utf8').trim();
} catch {
  /* created by the proxy on first start */
}

let reach = '未確認';
if (funnelOn) {
  try {
    const r = await fetch(`https://${publicHost}/.well-known/oauth-protected-resource`, {
      signal: AbortSignal.timeout(15000),
    });
    reach = r.ok ? 'OK' : `HTTP ${r.status}`;
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    reach = `失敗（${err.cause?.code ?? err.message}）。Funnel を開いた直後は1分ほどかかることがあります。`;
  }
}

console.log(`
==============================================================
 Gemini の 設定 → パーソナル インテリジェンス → アプリ連携 → カスタムアプリ
 に、このURLを貼ってください:

   https://${publicHost}/mcp

 承認画面で入れる owner_code:
   ${ownerCode || '(' + path.join(proxyConf, 'owner_code') + ' を見てください)'}

 外からの疎通: ${reach}
 OpenCode:     http://127.0.0.1:${env.BRIDGE_API_PORT ?? 8790}/v1
 Ctrl+C でブリッジとプロキシを止め${keepFunnel ? 'ます' : '、この Funnel のポートも閉じます'}。
==============================================================
`);

console.log(
  ' OpenCode で新しい会話を始めるたびに、ここにその会話用の開始プロンプトが出てクリップボードにも入ります。\n 新しい Tasks を開いて貼ってください。\n',
);
