import { parentPort, workerData } from 'node:worker_threads';
import { VolumeStore } from '../db.js';
import { fill } from '../../scripts/db-compat-lib';

// Opens the shared file like production does: `writer` = persistence worker (read-write), `reader` = analytics worker (readonly).
const { path, role, ms } = workerData as { path: string; role: 'writer' | 'reader'; ms: number };
const store = new VolumeStore(path, role === 'reader');
const errors: string[] = [];
let ops = 0;
const end = Date.now() + ms;
for (let i = 0; Date.now() < end; i++) {
  try {
    if (role === 'writer') {
      store.insertFillsIfAbsent(Array.from({ length: 20 }, (_, j) => fill(10_000 + i * 20 + j)) as never);
      if (i % 5 === 0) store.checkpointWal(); // PRAGMA wal_checkpoint(TRUNCATE) while readers are open: the real BUSY case
    }
    else store.lbFillsChunk(0, 0, '', 5000);
    ops++;
  } catch (e) { errors.push(String((e as Error).message)); }
  if (i % 10 === 0) await new Promise((r) => setTimeout(r, 0));
}
store.close();
parentPort!.postMessage({ role, ops, errors });
