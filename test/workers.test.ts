import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WorkerRegistry } from '../src/workers.ts';

function withFile(content: string, fn: (file: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), 'workers-'));
  try {
    const file = path.join(dir, 'workers.json');
    writeFileSync(file, content);
    fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a broken record in workers.json leaves the other ids readable', () => {
  const content = JSON.stringify({
    workers: [
      { id: 'good-1', created_at: '2026-01-01T00:00:00Z' },
      { id: 42, created_at: '2026-01-01T00:00:00Z' },
      { id: 'good-2', created_at: '2026-01-02T00:00:00Z', extra: true },
    ],
  });
  withFile(content, (file) => {
    const reg = new WorkerRegistry(file);
    assert.ok(reg.has('good-1'));
    assert.ok(reg.has('good-2'));
    assert.equal(reg.list().length, 2);
  });
});

test('an unreadable workers.json starts an empty registry', () => {
  withFile('not json', (file) => {
    assert.deepEqual(new WorkerRegistry(file).list(), []);
  });
});

test('ids written by add are read back after a restart', () => {
  withFile('{"workers":[]}', (file) => {
    const id = new WorkerRegistry(file).add();
    assert.ok(new WorkerRegistry(file).has(id));
  });
});
