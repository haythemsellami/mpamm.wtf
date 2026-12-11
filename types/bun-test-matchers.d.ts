// Vitest types matcher arguments loosely (`toBe(expected: unknown)`); the
// suite relies on that (e.g. a plain `string` against a `0x${string}` value).
// Extra overloads restore it without touching call sites.
import 'bun:test';

declare module 'bun:test' {
  interface Matchers<T> {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toStrictEqual(expected: unknown): void;
  }
}
