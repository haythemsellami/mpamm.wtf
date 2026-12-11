import { afterAll, expect, it } from 'bun:test';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { VolumeStore } from '../db.js';
import { seed } from '../../scripts/db-compat-lib';

const path = join(tmpdir(), `mpamm-conc-${process.pid}.db`);
afterAll(() => { for (const s of ['', '-wal', '-shm']) try { unlinkSync(path + s); } catch { /* gone */ } });

const run = (role: 'writer' | 'reader', ms: number) => new Promise<{ role: string; ops: number; errors: string[] }>((resolve, reject) => {
  const w = new Worker(new URL('./db-concurrency-worker.ts', import.meta.url), { workerData: { path, role, ms } });
  w.once('message', resolve); w.once('error', reject);
});

it('main reader + worker writer + readonly worker share one WAL file for 10 s without SQLITE_BUSY', async () => {
  const ms = Number(process.env.DB_CONC_MS ?? 10_000);
  const boot = new VolumeStore(path); seed(boot, 200); boot.close();
  const main = new VolumeStore(path, true);
  const jobs = [run('writer', ms), run('reader', ms)];
  const errors: string[] = []; let mainOps = 0;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { main.recentFills(500); mainOps++; } catch (e) { errors.push(String((e as Error).message)); }
    await new Promise((r) => setTimeout(r, 1));
  }
  const results = await Promise.all(jobs);
  main.close();
  for (const r of results) { expect(r.ops).toBeGreaterThan(0); errors.push(...r.errors); }
  expect(mainOps).toBeGreaterThan(0);
  expect(errors).toEqual([]);
}, 40_000);
