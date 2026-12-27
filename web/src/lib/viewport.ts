import { useEffect, useState } from 'react';

/** JS-driven breakpoints — the app styles inline (no media queries), so
 *  responsiveness is conditional rendering keyed on the viewport, the same
 *  approach as the pamm.wtf reference. Below MOBILE the layout swaps to
 *  stacked panels + bottom navigation. */
const MOBILE_W = 700;

export function useViewport(): { mobile: boolean } {
  const [w, setW] = useState(() => document.documentElement.clientWidth);
  useEffect(() => {
    const on = () => setW(document.documentElement.clientWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return { mobile: w < MOBILE_W };
}
