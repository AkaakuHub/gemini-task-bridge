// Worker ids for Tasks sessions. Each new Tasks gets a random UUID when the broker mints a worker;
// next_job refuses any other id, so a sub-agent or a typo cannot pose as a worker.
// The list is kept in a small JSON file so a restart of the bridge keeps old Tasks working.
// The file's shape is WorkerRegistryFile in proto/gemini_task_bridge/v1/workers.proto.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { create, fromJson, toJson } from '@bufbuild/protobuf';
import type { JsonValue } from '@bufbuild/protobuf';
import { WorkerRecordSchema, WorkerRegistryFileSchema } from './gen/gemini_task_bridge/v1/workers_pb.ts';
import type { WorkerRecordJson } from './gen/gemini_task_bridge/v1/workers_pb.ts';

export type WorkerRecord = Required<WorkerRecordJson>;

export class WorkerRegistry {
  readonly file: string | null;
  readonly ids = new Map<string, { created_at: string }>();

  constructor(file: string | null = null) {
    this.file = file;
    if (file) {
      let saved: unknown[] = [];
      try {
        const workers = (JSON.parse(readFileSync(file, 'utf8')) as { workers?: unknown }).workers;
        if (Array.isArray(workers)) saved = workers;
      } catch {
        /* no file yet */
      }
      // Each record is read on its own: one broken record must not drop the ids of the other Tasks.
      for (const item of saved) {
        try {
          const w = fromJson(WorkerRecordSchema, item as JsonValue, { ignoreUnknownFields: true });
          if (w.id) this.ids.set(w.id, { created_at: w.createdAt });
        } catch {
          /* skip a record that does not match WorkerRecord */
        }
      }
    }
  }

  add(): string {
    const id = randomUUID();
    this.ids.set(id, { created_at: new Date().toISOString() });
    this.#save();
    return id;
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  remove(id: string): boolean {
    const ok = this.ids.delete(id);
    if (ok) this.#save();
    return ok;
  }

  list(): WorkerRecord[] {
    return [...this.ids].map(([id, v]) => ({ id, ...v }));
  }

  #save(): void {
    if (!this.file) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    const data = create(WorkerRegistryFileSchema, {
      workers: this.list().map((w) => ({ id: w.id, createdAt: w.created_at })),
    });
    // alwaysEmitImplicit keeps "workers": [] in the file when the list is empty.
    writeFileSync(tmp, JSON.stringify(toJson(WorkerRegistryFileSchema, data, { alwaysEmitImplicit: true }), null, 2));
    renameSync(tmp, this.file);
  }
}
