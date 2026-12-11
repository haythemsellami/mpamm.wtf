// Test-only helpers for what bun:test has no native equivalent of. Not exported from
// index.ts, so app bundles never see it. Import as `@shared/test-utils`.
import { jest, mock } from 'bun:test';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const envSaved = new Map<string, string | undefined>();
/** Set (or delete, with undefined) a process.env key until unstubAllEnvs(). */
export function stubEnv(name: string, value: string | undefined): void {
  if (!envSaved.has(name)) envSaved.set(name, process.env[name]);
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
}
export function unstubAllEnvs(): void {
  for (const [name, value] of envSaved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  envSaved.clear();
}

const globalSaved = new Map<string, PropertyDescriptor | undefined>();
/** Replace a globalThis property until unstubAllGlobals(). */
export function stubGlobal(name: string, value: unknown): void {
  if (!globalSaved.has(name)) globalSaved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: true });
}
export function unstubAllGlobals(): void {
  for (const [name, desc] of globalSaved) { if (desc) Object.defineProperty(globalThis, name, desc); else delete (globalThis as Record<string, unknown>)[name]; }
  globalSaved.clear();
}

const pristine = new Map<string, Record<string, unknown>>();
const mocked = new Set<string>();
async function realExports(path: string): Promise<Record<string, unknown>> {
  const known = pristine.get(path);
  if (known) return known;
  const real = { ...(await import(path)) };
  pristine.set(path, real);
  return real;
}
/** Replace a module until restoreModules(). A relative spec resolves against the calling file, so pass its
 *  `import.meta`. The real exports are copied before the first mock (the factory receives that copy). bun's
 *  mock.module is process-wide and mutates the real namespace in place, so a mock left in place poisons every
 *  later file of the process: every file that mocks must call restoreModules() in afterAll. */
export async function mockModule(
  from: ImportMeta, spec: string,
  factory: (real: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>,
): Promise<void> {
  const path = Bun.resolveSync(spec, dirname(fileURLToPath(from.url)));
  const snapshot = await realExports(path);
  mock.module(path, () => factory(snapshot));
  mocked.add(path);
}
/** Hand every module replaced by mockModule back its real exports. Call from afterAll. */
export function restoreModules(): void {
  for (const path of mocked) mock.module(path, () => pristine.get(path)!);
  mocked.clear();
}

/** Re-evaluate a module (bun has no registry reset): a cache-busting query gives a fresh instance. The token is random,
 *  not a counter: on canary a counter query returned a stale instance after the same module had been mocked and restored. */
export function freshImport<M = Record<string, unknown>>(url: string | URL): Promise<M> {
  // bun ignores the query on file: URLs, so a URL is converted to its path first
  const spec = typeof url === 'string' ? url : fileURLToPath(url);
  return import(`${spec}?fresh=${crypto.randomUUID()}`) as Promise<M>;
}

/** Let pending promise continuations run (fake timers do not drain microtasks). */
export async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}
/** Yield one real macrotask (setImmediate stays real under bun's fake timers). */
export const yieldLoop = (): Promise<void> => new Promise((r) => setImmediate(r));
/** The error a promise rejects with (stable bun hangs on `expect(pending).rejects`). */
export async function rejectionOf(p: Promise<unknown>): Promise<Error> {
  try { await p; } catch (e) { return e as Error; }
  throw new Error('expected the promise to reject');
}
/** Advance fake time in small steps, draining microtasks after each, so promise chains
 *  that arm the next timer interleave the way they do in real time. */
export async function advanceTimersAsync(ms: number, step = 1): Promise<void> {
  await flushMicrotasks();
  for (let left = ms; left > 0; left -= step) { jest.advanceTimersByTime(Math.min(step, left)); await flushMicrotasks(); }
  await flushMicrotasks();
}
/** Run timers until none remain (bounded), draining microtasks between rounds. */
export async function runAllTimersAsync(limit = 1000): Promise<void> {
  await flushMicrotasks();
  for (let i = 0; i < limit && jest.getTimerCount() > 0; i++) { jest.runOnlyPendingTimers(); await flushMicrotasks(); await yieldLoop(); }
  await flushMicrotasks();
}

/** Retry `check` until it stops throwing; advances fake time when fake timers are active. */
export async function waitFor<T>(check: () => T | Promise<T>, { timeout = 1000, interval = 10 } = {}): Promise<T> {
  const fake = jest.isFakeTimers();
  const deadline = Date.now() + timeout;
  for (;;) {
    try { return await check(); } catch (error) {
      if (Date.now() >= deadline) throw error;
      if (fake) await advanceTimersAsync(interval, interval); else await new Promise((r) => setTimeout(r, interval));
    }
  }
}
