import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SessionMapEmbedder } from '@/shared/types.js';

type EmbedReply = { id: number; vector?: number[]; error?: string };
type PendingReply = { resolve: (vector: Float32Array) => void; reject: (error: Error) => void };

const IDLE_STOP_MS = 30_000;

/** Used by the Session Map composition to embed topics in a child process that stops itself when idle. */
export function createProcessEmbedder(modelDirectory: string): SessionMapEmbedder {
  let worker: ChildProcess | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let nextId = 1;
  const pending = new Map<number, PendingReply>();

  const startWorker = (): ChildProcess => {
    // `.ts` when running from source, `.js` from the build.
    const extension = path.extname(fileURLToPath(import.meta.url));
    const child = fork(
      fileURLToPath(new URL(`./session-map-embedding.worker${extension}`, import.meta.url)),
      [modelDirectory],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
    );
    const fail = (error: Error) => {
      if (worker !== child) {
        return;
      }
      worker = null;
      for (const reply of pending.values()) {
        reply.reject(error);
      }
      pending.clear();
    };
    child.on('message', ({ id, vector, error }: EmbedReply) => {
      const reply = pending.get(id);
      pending.delete(id);
      if (vector?.length) {
        reply?.resolve(Float32Array.from(vector));
      } else {
        reply?.reject(new Error(error ?? 'The embedding process returned nothing'));
      }
    });
    child.on('error', fail);
    child.on('exit', (code) => fail(new Error(`The embedding process exited with code ${code}`)));
    // Neither the process nor its channel should keep a stopping server alive.
    child.unref();
    child.channel?.unref();
    return child;
  };

  return (chunks) => new Promise<Float32Array>((resolve, reject) => {
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    worker ??= startWorker();
    const id = nextId;
    nextId += 1;
    pending.set(id, { resolve, reject });
    worker.send({ id, chunks }, (error) => {
      if (error && pending.delete(id)) {
        reject(error);
      }
    });
  }).finally(() => {
    if (pending.size === 0) {
      idleTimer = setTimeout(() => {
        const idleWorker = worker;
        worker = null;
        idleWorker?.kill();
      }, IDLE_STOP_MS);
      idleTimer.unref();
    }
  });
}
