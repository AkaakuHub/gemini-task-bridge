// Worker ids for Tasks sessions. Each Tasks gets a random UUID from POST /admin/workers;
// next_job refuses any other id, so a sub-agent or a typo cannot pose as a worker.
// The list is kept in a small JSON file so a restart of the bridge keeps old Tasks working.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';

export class WorkerRegistry {
  constructor(file = null) {
    this.file = file;
    this.ids = new Map(); // id -> { created_at }
    if (file) {
      try {
        for (const w of JSON.parse(readFileSync(file, 'utf8')).workers ?? []) this.ids.set(w.id, { created_at: w.created_at });
      } catch {
        /* no file yet */
      }
    }
  }

  add() {
    const id = randomUUID();
    this.ids.set(id, { created_at: new Date().toISOString() });
    this.#save();
    return id;
  }

  has(id) {
    return this.ids.has(id);
  }

  remove(id) {
    const ok = this.ids.delete(id);
    if (ok) this.#save();
    return ok;
  }

  list() {
    return [...this.ids].map(([id, v]) => ({ id, ...v }));
  }

  #save() {
    if (!this.file) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify({ workers: this.list() }, null, 2));
    renameSync(tmp, this.file);
  }
}
