import { useEffect, useRef, useSyncExternalStore } from 'react';

export type Hover = { c: string; i: number } | null;

export function createHover() {
  let cur: Hover = null;
  let raf = 0;
  const subs = new Set<() => void>();
  const set = (h: Hover) => {
    if (h === null) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    if (h?.c === cur?.c && h?.i === cur?.i) return;
    cur = h;
    subs.forEach((fn) => fn());
  };
  return {
    set,
    at: (c: string) => (cur?.c === c ? cur.i : -1),
    sub: (fn: () => void) => {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
    leave: () => {
      cancelAnimationFrame(raf);
      raf = 0;
      set(null);
    },
    track(c: string, el: Element, clientX: number, n: number) {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const r = el.getBoundingClientRect();
        set({ c, i: Math.round(Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * (n - 1)) });
      });
    },
  };
}

export type HoverStore = ReturnType<typeof createHover>;

export const useHoverStore = (): HoverStore => {
  const h = (useRef<HoverStore>().current ??= createHover());
  useEffect(() => h.leave, [h]);
  return h;
};

export const useHoverSel = <T>(h: HoverStore, pick: (at: HoverStore['at']) => T): T => useSyncExternalStore(h.sub, () => pick(h.at));
