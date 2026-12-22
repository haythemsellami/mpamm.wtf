import { describe, expect, it } from 'vitest';
import { fmtAmt, fmtAmtFull, fmtLag, fmtLagMs, fmtPx, fmtUsd, fmtVolUsd, pathOf, segs, takerFeeLabel } from './format';

/**
 * With the token's decimals, an amount is rendered EXACTLY as it traded —
 * on-chain amounts are integers of 10^-decimals, so the true value never has
 * more fractional digits than that. Every raw value below was decoded from a
 * real Monad log.
 */
describe('fmtAmt — exact to the token when decimals are known', () => {
  it('prints an 8dp token exactly, not rounded to significant digits', () => {
    expect(fmtAmt(0.07285608, 8)).toBe('0.07285608'); // 7285608 sats of cbBTC
    expect(fmtAmt(0.19710391, 8)).toBe('0.19710391'); // 19710391 sats
    expect(fmtAmt(0.079153, 8)).toBe('0.079153'); // trailing zeros trimmed
  });

  it('prints a 6dp stable exactly', () => {
    expect(fmtAmt(329.321994, 6)).toBe('329.321994'); // the Capricorn USDC leg
  });

  it('strips IEEE noise instead of printing it as precision', () => {
    // These doubles print their own binary residue via String(); the true
    // on-chain amounts are 3.3335 and 7.4387 ETH.
    expect(String(3.3335000000000004)).toContain('0000000000');
    expect(fmtAmt(3.3335000000000004, 18)).toBe('3.3335');
    expect(fmtAmt(7.438700000000001, 18)).toBe('7.4387');
  });

  it('recovers an 18dp amount that still fits a double', () => {
    expect(fmtAmt(6.504111526424, 18)).toBe('6.504111526424');
  });

  it('keeps the visibly-approximate k/M form above 1k', () => {
    // "445.20k" cannot be misread as exact the way "0.07286" can; the full
    // figure travels in the tooltip instead of widening every row.
    expect(fmtAmt(445_198.1025903733, 18)).toBe('445.20k');
    expect(fmtAmtFull(445_198.1025903733, 18)).toBe('445198.102590373');
  });

  it('falls back to significant digits when decimals are unknown', () => {
    expect(fmtAmt(0.0000147058)).toBe('0.00001471');
  });
});

/**
 * Amount/price formatting is scale-sensitive on this dashboard: token unit
 * values span 3.1 million to one (MON ~$0.02 vs cbBTC ~$68k), and the whole
 * point of the numbers is basis points. Every magnitude below was measured off
 * the live API (leaderboard fills + the quote matrix) rather than invented.
 */

describe('fmtAmt — significant digits, not decimal places', () => {
  it('keeps the k/M compaction above 1000', () => {
    expect(fmtAmt(454_545.45)).toBe('454.55k');
    expect(fmtAmt(2_370_000)).toBe('2.37M');
    expect(fmtAmt(4_545.45)).toBe('4.55k');
  });

  it('leaves the common rows exactly as they were (≥0.1 is unchanged)', () => {
    expect(fmtAmt(0.19710391)).toBe('0.1971'); // the real cbBTC/ETH fill
    expect(fmtAmt(454.5454545)).toBe('454.5455');
    expect(fmtAmt(45.45454545)).toBe('45.4545');
  });

  it('no longer rounds a small-unit token to zero', () => {
    // $1 of cbBTC. The old fixed 4dp rendered this as "0.0000".
    expect(fmtAmt(0.0000147058)).toBe('0.00001471');
    // $10 of cbBTC — was "0.0001", one significant digit.
    expect(fmtAmt(0.000147058)).toBe('0.0001471');
    // $100 of cbBTC — was "0.0015".
    expect(fmtAmt(0.001470588)).toBe('0.001471');
  });

  it('holds 4 significant digits down to 1e-5 (a sub-cent BTC amount)', () => {
    for (const x of [0.5, 0.05, 0.005, 0.0005, 0.00005]) {
      const sig = fmtAmt(x)
        .replace(/^0\.0*/, '')
        .replace('.', '');
      expect(sig.length).toBeGreaterThanOrEqual(4);
    }
  });

  it('renders every amount that can exist on-chain, down to one satoshi', () => {
    // 8dp is the finest resolution any tracked token has (WBTC/cbBTC), so the
    // cap is exactly the representable floor: 1e-8 still shows, and precision
    // only tapers below it — where no real balance can land.
    expect(fmtAmt(0.00000001)).toBe('0.00000001'); // 1 sat of cbBTC
    expect(fmtAmt(0.000005)).toBe('0.00000500');
    expect(fmtAmt(0.000000001234).split('.')[1].length).toBe(8);
  });

  it('handles the degenerate inputs without emitting NaN', () => {
    expect(fmtAmt(0)).toBe('0');
    expect(fmtAmt(Number.NaN)).toBe('—');
    expect(fmtAmt(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('fmtPx — resolves finer than the basis point being measured', () => {
  it('fixes the markets the old toFixed(5) degraded', () => {
    // MON/USDC is ~70% of all leaderboard fills. toFixed(5) gave "0.02122",
    // a ±2.4bps rounding on the very number the dashboard exists to measure.
    expect(fmtPx(0.021215136214997776)).toBe('0.0212151');
    // MON/ETH collapsed to "0.00001" — one significant digit.
    expect(fmtPx(0.00001119777994417908)).toBe('0.0000111978');
  });

  it('keeps large prices narrow enough not to clip a cell or axis gutter', () => {
    expect(fmtPx(2010.491711114444)).toBe('2010.49');
    expect(fmtPx(63186.19961340694)).toBe('63186.20');
    expect(fmtPx(3071010.5)).toBe('3071010.50');
  });

  it('mid-range prices keep six significant digits', () => {
    expect(fmtPx(32.998389156379496)).toBe('32.9984');
  });

  it('resolves better than 0.1bp on every tracked market magnitude', () => {
    for (const px of [0.00001119777994, 0.021215136215, 32.998389156, 2010.4917111, 63186.199613]) {
      const shown = Number(fmtPx(px));
      // the rounding error the display introduces, in bps
      const errBps = (Math.abs(shown - px) / px) * 1e4;
      expect(errBps).toBeLessThan(0.1);
    }
  });

  it('handles the degenerate inputs without emitting NaN', () => {
    expect(fmtPx(0)).toBe('0');
    expect(fmtPx(Number.NaN)).toBe('—');
  });
});

/**
 * The quote chart derives tick decimals from the STEP between gridlines, so
 * ticks are always distinguishable. This mirrors that rule (QuoteCanvas keeps
 * it inline against the canvas context) and pins the case that was broken:
 * MON/ETH rendered all five gridlines as "0.00001".
 */
const tickLabels = (mn: number, mx: number, GRID = 4) => {
  const dp = Math.min(10, Math.max(0, -Math.floor(Math.log10((mx - mn) / GRID))));
  return Array.from({ length: GRID + 1 }, (_, g) => (mn + (mx - mn) * (g / GRID)).toFixed(dp));
};

describe('quote-chart tick precision', () => {
  it('gives MON/ETH five DISTINCT gridlines (all were "0.00001")', () => {
    const labels = tickLabels(0.0000111, 0.0000113); // the live MON/ETH band
    expect(new Set(labels).size).toBe(5);
  });

  it('does not over-precision a large-price axis', () => {
    const labels = tickLabels(68208, 68310); // the live BTC/AUSD band
    expect(new Set(labels).size).toBe(5);
    for (const l of labels) expect(l.length).toBeLessThanOrEqual(9);
  });

  it('keeps ticks distinct across every live market band', () => {
    const bands: [number, number][] = [
      [0.02204, 0.02222], // MON/AUSD
      [0.02152, 0.02274], // MON/USDC
      [32.708, 32.742], // BTC/ETH
      [2083.9, 2087.9], // ETH/AUSD
      [3082868, 3088146], // BTC/MON
    ];
    for (const [mn, mx] of bands) expect(new Set(tickLabels(mn, mx)).size).toBe(5);
  });
});

/**
 * Volume passed $1B on 2026-08-31 and the millions rung started printing
 * "$1016.10M" — a number the eye has to parse digit by digit, at a resolution
 * (±$10M) coarser than a whole week of Monad flow.
 */
describe('fmtVolUsd — the rung matches the magnitude', () => {
  it('prints past a billion in billions, to $1M of resolution', () => {
    expect(fmtVolUsd(1_016_100_000)).toBe('$1.016B'); // the live all-time total
    expect(fmtVolUsd(1_017_400_000)).toBe('$1.017B'); // one $1.3M day later — the tile MOVED
    expect(fmtVolUsd(23_456_700_000)).toBe('$23.457B');
  });

  it('keeps the millions and thousands rungs unchanged', () => {
    expect(fmtVolUsd(1_016_100)).toBe('$1.02M');
    expect(fmtVolUsd(12_340_000)).toBe('$12.34M');
    expect(fmtVolUsd(420_000)).toBe('$420k');
    expect(fmtVolUsd(0)).toBe('$0k');
  });

  it('never prints a rung at the magnitude above it', () => {
    // Rounding at 2dp/0dp can carry a value INTO the next rung's territory, so
    // each threshold is set where that carry happens — not at the round 1e9/1e6.
    expect(fmtVolUsd(999_994_000)).toBe('$999.99M');
    expect(fmtVolUsd(999_999_000)).toBe('$1.000B'); // would have been "$1000.00M"
    expect(fmtVolUsd(999_400)).toBe('$999k');
    expect(fmtVolUsd(999_900)).toBe('$1.00M'); // would have been "$1000k"
  });
});

describe('fmtUsd — same billions rung, for a leaderboard row that outgrows $1B', () => {
  it('scales to B and leaves every rung below it alone', () => {
    expect(fmtUsd(1_016_100_000)).toBe('$1.016B');
    expect(fmtUsd(1_234_000)).toBe('$1.23M');
    expect(fmtUsd(4_500)).toBe('$4.5k');
    expect(fmtUsd(12.34)).toBe('$12.34');
  });

  it('switches rung where the one below ROUNDS UP, not at the round unit', () => {
    // Selecting on x >= 1e9/1e6/1e3 rounds these one magnitude past their own
    // rung — "$1000.00M", "$1000.0k", "$1000.00" — the label this ladder exists
    // to remove. Each pair below straddles a carry point.
    expect(fmtUsd(999_994_000)).toBe('$999.99M');
    expect(fmtUsd(999_999_999)).toBe('$1.000B');
    expect(fmtUsd(999_949)).toBe('$999.9k');
    expect(fmtUsd(999_999)).toBe('$1.00M');
    expect(fmtUsd(999.99)).toBe('$999.99');
    expect(fmtUsd(999.999)).toBe('$1.0k');
  });
});

describe('takerFeeLabel — the fee the Execution prose quotes', () => {
  it("prefers the live reference row's fee", () => {
    expect(takerFeeLabel(2.25, 4.5)).toBe('2.3');
  });
  it("falls back to the CEX's configured fee when no row is live (a Kraken closure)", () => {
    expect(takerFeeLabel(undefined, 2.5)).toBe('2.5');
  });
  it('shows a dash only when neither is known', () => {
    expect(takerFeeLabel(undefined, undefined)).toBe('—');
  });
});

describe('fmtLag — the header chip for a fill tail that is behind', () => {
  it('prints minutes up to 90, never 0m', () => {
    expect(fmtLag(121_000)).toBe('2m'); // just past the server's threshold
    expect(fmtLag(10_000)).toBe('1m');
    expect(fmtLag(89 * 60_000)).toBe('89m');
  });
  it('prints hours with one decimal under 10, whole above', () => {
    expect(fmtLag(90 * 60_000)).toBe('1.5h');
    expect(fmtLag(31 * 3_600_000)).toBe('31h'); // the 2026-11-12 outage itself
  });
  it('prints days from two days on', () => {
    expect(fmtLag(306_476_100)).toBe('3.5d'); // 1,021,587 blocks × 300 ms
  });
});

describe('fmtLagMs — a venue’s LAG in the QUOTE legend', () => {
  it('prints ms under a second and tenths of a second from one', () => {
    expect(fmtLagMs(0)).toBe('0ms'); // the venue leads
    expect(fmtLagMs(999)).toBe('999ms');
    expect(fmtLagMs(1_000)).toBe('1.0s');
    expect(fmtLagMs(1_250)).toBe('1.3s');
  });
  it('prints a dash where the service has no estimate', () => {
    expect(fmtLagMs(undefined)).toBe('—'); // absent from the stats row
    expect(fmtLagMs(null)).toBe('—');
    expect(fmtLagMs(Number.NaN)).toBe('—');
  });
});

describe('pathOf/segs', () => {
  it('joins 0.1-resolution points', () => {
    expect(
      pathOf([
        [0, 1.04],
        [10.06, 2],
      ]),
    ).toBe('M0.0,1.0 L10.1,2.0');
    expect(segs([[1, 2]])).toBe('1.0,2.0');
  });
});
