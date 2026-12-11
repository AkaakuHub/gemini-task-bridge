// Shows the start prompt for a new Tasks on the bridge's console and puts it on the clipboard.
import { spawnSync } from 'node:child_process';
import { startPrompt } from './prompt.js';

export function copyToClipboard(text) {
  const tries =
    process.platform === 'win32'
      ? [['clip', []]]
      : process.platform === 'darwin'
        ? [['pbcopy', []]]
        : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];
  for (const [cmd, args] of tries) {
    const r = spawnSync(cmd, args, { input: text });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

export function announcePrompt(workerId, { reason = '', clipboard = true, out = console.log } = {}) {
  const prompt = startPrompt(workerId);
  const copied = clipboard && copyToClipboard(prompt);
  out(`\x07
================ 新しい Tasks に貼る開始プロンプト ================
${reason ? reason + '\n' : ''}${prompt}
====================================================================
 worker_id: ${workerId}
 ${copied ? 'クリップボードにコピーしました。新しい Tasks を開いて貼ってください。' : '上の枠の中を新しい Tasks に貼ってください。'}
`);
  return prompt;
}
