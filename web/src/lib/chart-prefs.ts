import { useSyncExternalStore } from 'react';
import { EPOCH_MS } from './quote-viewport';

/** Presentation-only state lives outside the dashboard store, so a change repaints just the pieces that read it. */
function store<T>(init: T) {
  let v = init;
  const subs = new Set<() => void>();
  const sub = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; }, get = () => v; // stable, so React keeps the subscription
  return {
    get,
    set: (next: T) => { v = next; subs.forEach((s) => s()); },
    use: () => useSyncExternalStore(sub, get),
  };
}

// nbbo: best bid / best ask lines across the selected venues (reference excluded); markers, volume: swap dots and volume bars (both load the fills feed); stepMs: volume bucket
const DEFAULTS = { nbbo: true, markers: false, volume: false, stepMs: 500 };
export type ChartPrefs = typeof DEFAULTS;
const prefs = store<ChartPrefs>(DEFAULTS);
export const useChartPrefs = prefs.use;
export const setChartPrefs = (patch: Partial<ChartPrefs>): void => prefs.set({ ...prefs.get(), ...patch });
export const resetChartPrefs = (): void => prefs.set(DEFAULTS);

/** The hovered time (frame timeline, snapped to half an epoch so the crosshair tags and the legends show the same sample and re-render
 *  only when a value can change); null = latest. */
const hover = store<number | null>(null);
export const snapTs = (t: number): number => Math.floor(t / (EPOCH_MS / 2)) * (EPOCH_MS / 2); // floor: a bucket edge (every volume step is a multiple) stays in its bar
export const setHoverTs = (t: number | null): void => { if (t !== hover.get()) hover.set(t); }; // callers snap (once)
export const useHoverTs = hover.use;
