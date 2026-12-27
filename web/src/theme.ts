import type { VenueMeta } from '@shared';

export type Theme = 'light' | 'dark';

/** Official Monad logomark fill — the brand kit's logo SVGs ship #836EF9
 *  (monad.xyz/brand-and-media-kit; #6E54FF is the palette-primary swatch, kept
 *  as our theme-color). The mark stays this in BOTH themes (brand mark, not
 *  the theme accent). */
export const LOGO_PURPLE = '#836EF9';

/** Neutral fallback for a missing/unknown venue color (theme-aware) — used when a
 *  venueId has no registry entry yet, so a swatch/line never renders `undefined`. */
const VENUE_FALLBACK: Record<Theme, string> = { light: '#8A8375', dark: '#B9BCC6' };

/**
 * The single source of truth for a venue's line/ribbon/swatch/bar color: read the
 * backend-defined `VenueMeta.color` for the active theme. The frontend keeps NO
 * color table of its own — pass the VenueMeta (from `state.venues`) straight in.
 */
export function venueColor(v: VenueMeta | undefined, theme: Theme): string {
  return v ? v.color[theme] : VENUE_FALLBACK[theme];
}
