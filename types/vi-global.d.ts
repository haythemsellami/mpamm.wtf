// bun test injects a global `vi` with the full Vitest surface at runtime, but
// @types/bun's `vi` only lists a subset. Tests that need the rest use this
// global (no import) so `bun check` sees the same API the runner provides.
import type { Mock, vi as bunVi } from 'bun:test';

type Base = Omit<typeof bunVi, 'useFakeTimers' | 'mock'>;

declare global {
  const vi: Base & {
    useFakeTimers(opts?: { now?: number | Date; toFake?: string[] }): void;
    setSystemTime(now?: number | Date): void;
    advanceTimersByTimeAsync(ms: number): Promise<void>;
    runAllTimersAsync(): Promise<void>;
    resetModules(): void;
    doMock(path: string, factory?: () => unknown): void;
    waitFor<T>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }): Promise<T>;
    hoisted<T>(fn: () => T): T;
    mock(path: string, factory?: (original: <M = Record<string, unknown>>() => Promise<M>) => unknown): void;
    importActual<M = Record<string, unknown>>(path: string): Promise<M>;
    mocked<T>(item: T): T extends (...args: infer A) => infer R ? Mock<(...args: A) => R> : T;
    stubEnv(name: string, value: string | undefined): void;
    unstubAllEnvs(): void;
    stubGlobal(name: string, value: unknown): void;
    unstubAllGlobals(): void;
  };
}

export {};
