// Shows the start prompt for a new Tasks on the bridge's console and puts it on the clipboard.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { startPrompt } from './prompt.ts';

let cachedIsWsl: boolean | null = null;

function isWsl(): boolean {
  if (cachedIsWsl !== null) return cachedIsWsl;
  if (process.platform !== 'linux') {
    cachedIsWsl = false;
    return false;
  }
  if (process.env.WSL_DISTRO_NAME) {
    cachedIsWsl = true;
    return true;
  }
  try {
    cachedIsWsl = /microsoft/i.test(readFileSync('/proc/version', 'utf8'));
  } catch {
    cachedIsWsl = false;
  }
  return cachedIsWsl;
}

const PS_UTF8_CLIPBOARD =
  '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
  '$t = [Console]::In.ReadToEnd(); ' +
  'Set-Clipboard -Value $t';

export function copyToClipboard(text: string): boolean {
  const tries: [string, string[]][] = [];
  if (process.platform === 'win32') {
    tries.push(
      ['powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', PS_UTF8_CLIPBOARD]],
      ['clip.exe', []],
    );
  } else if (process.platform === 'darwin') {
    tries.push(['pbcopy', []]);
  } else {
    if (isWsl()) {
      tries.push(
        ['powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', PS_UTF8_CLIPBOARD]],
        ['clip.exe', []],
      );
    }
    tries.push(['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]);
  }
  for (const [cmd, args] of tries) {
    const r = spawnSync(cmd, args, {
      input: Buffer.from(text, 'utf8'),
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 5000,
    });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

export function announcePrompt(
  workerId: string,
  {
    reason = '',
    mention = '',
    deviceName = '',
    extra = '',
    clipboard = true,
    out = console.log,
  }: {
    reason?: string;
    mention?: string;
    deviceName?: string;
    extra?: string;
    clipboard?: boolean;
    out?: (text: string) => void;
  } = {},
): { prompt: string; copied: boolean } {
  const prompt = startPrompt(workerId, { mention, deviceName, extra });
  const copied = clipboard && copyToClipboard(prompt);
  out(`\x07
================ 新しい Tasks に貼る開始プロンプト ================
${reason ? reason + '\n' : ''}${prompt}
====================================================================
 worker_id: ${workerId}
 ${copied ? 'クリップボードにコピーしました。新しい Tasks を開いて貼ってください。' : '上の枠の中を新しい Tasks に貼ってください。'}
`);
  return { prompt, copied };
}
