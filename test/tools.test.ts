import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_DEVICE_NAME_LENGTH, resolveDeviceName, sanitizeDeviceName, toolNames } from '../src/tools.ts';
import { startPrompt } from '../src/prompt.ts';
import { Broker } from '../src/broker.ts';
import type { Broker as BrokerT } from '../src/broker.ts';

// oxlint-disable-next-line typescript/no-explicit-any
const nextJob = (b: BrokerT, ...args: Parameters<BrokerT['nextJob']>): Promise<Record<string, any>> =>
  b.nextJob(...args);

test('sanitizeDeviceName strips domain suffix, normalizes separators, and caps length', () => {
  assert.equal(sanitizeDeviceName('TakeBook.local'), 'takebook');
  assert.equal(sanitizeDeviceName('Take-Book-WSL.corp.example.com'), 'take_book_wsl');
  assert.equal(sanitizeDeviceName('DESKTOP-7K9Q2M1'), 'desktop_7k9q2m1');
  assert.equal(sanitizeDeviceName('  ___my--host___  '), 'my_host');
  assert.equal(sanitizeDeviceName(''), '');
  assert.equal(sanitizeDeviceName('作業用PC'), 'pc');
  assert.equal(sanitizeDeviceName('日本語のみ'), '');

  const longA = sanitizeDeviceName('very_long_corporate_workstation_hostname_alpha');
  const longB = sanitizeDeviceName('very_long_corporate_workstation_hostname_beta');
  assert.ok(longA.length <= MAX_DEVICE_NAME_LENGTH);
  assert.ok(longB.length <= MAX_DEVICE_NAME_LENGTH);
  assert.notEqual(longA, longB);
  assert.ok(`get_job_chunk_${longA}`.length <= 64);
});

test('resolveDeviceName distinguishes empty BRIDGE_DEVICE_NAME from unset', () => {
  assert.equal(resolveDeviceName({ BRIDGE_DEVICE_NAME: '' }, 'takebook'), '');
  assert.equal(resolveDeviceName({ BRIDGE_DEVICE_NAME: '   ' }, 'takebook'), '');
  assert.equal(resolveDeviceName({ BRIDGE_DEVICE_NAME: 'Desk-PC.local' }, 'takebook'), 'desk_pc');
  assert.equal(resolveDeviceName({}, 'TakeBook.local'), 'takebook');
  assert.match(resolveDeviceName({}, '日本語ホスト'), /^dev_[0-9a-f]{4}$/);
  assert.throws(() => resolveDeviceName({ BRIDGE_DEVICE_NAME: '!!!' }, 'takebook'), /no ASCII alphanumeric/);
});

test('toolNames and startPrompt reflect device-scoped tool names', () => {
  assert.deepEqual(toolNames(''), {
    device: '',
    nextJob: 'next_job',
    getJobChunk: 'get_job_chunk',
    submitResult: 'submit_result',
  });
  assert.deepEqual(toolNames('TakeBook.local'), {
    device: 'takebook',
    nextJob: 'next_job_takebook',
    getJobChunk: 'get_job_chunk_takebook',
    submitResult: 'submit_result_takebook',
  });

  const p = startPrompt('worker-1', { deviceName: 'takebook', mention: '@Task Bridge' });
  assert.ok(p.startsWith('@Task Bridge\n'));
  assert.match(p, /on device "takebook"/);
  assert.match(p, /next_job_takebook/);
  assert.match(p, /get_job_chunk_takebook/);
  assert.match(p, /submit_result_takebook/);
  assert.doesNotMatch(p, /custom app "task-bridge"/);
});

test('Broker chunk notes use device-scoped tool names when deviceName is set', async () => {
  const b = new Broker({ maxWaitS: 1, chunkChars: 80, deviceName: 'takebook', mintWorker: () => 'W1' });
  const r = b.submitRequest({
    messages: [{ role: 'user', content: 'x'.repeat(300) }],
    tools: [],
  });
  const first = await nextJob(b, 'W1', 1);
  assert.match(first.note, /get_job_chunk_takebook/);
  b.submitResult({ job_id: first.job_id, content: 'ok' });
  await r.promise;
});
