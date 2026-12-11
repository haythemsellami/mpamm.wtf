// Adapter-side quote-outage reporting (venues/quote-health.ts): dig the shared
// revert reason out of an allowFailure multicall so a venue that leaves the
// grid says WHY, instead of reading as an adapter we broke.
import { describe, expect, it } from 'bun:test';
import { createQuoteOutageLatch, createQuoteOutageReporter, QuoteHealthBatch, quoteOutageReason } from '../quote-health.js';

/**
 * The real viem error a reverted leg carries, recorded live from ThogAMM while
 * it was paused (2026-08-04): the decoded Error(string) sits on `cause.reason`,
 * one level under the execution error, and the rendered message repeats it.
 */
const PAUSED_ERROR = Object.assign(
  new Error('The contract function "makerQuoteExactInput" reverted with the following reason:\nmaker: paused\n\nContract Call:\n  address:   0x80c74517BCC2D67fFE02D3ED886796272F647210'),
  { name: 'ContractFunctionExecutionError', cause: Object.assign(new Error('...'), { name: 'ContractFunctionRevertedError', reason: 'maker: paused' }) },
);
/** the same revert with no decoded `reason` — only the rendered message. */
const MESSAGE_ONLY_ERROR = new Error('The contract function "makerQuoteExactInput" reverted with the following reason:\nmaker: paused');

const failed = (error: unknown) => ({ status: 'failure' as const, error });
const ok = { status: 'success' as const };

describe('quoteOutageReason', () => {
  it('names the shared revert reason when every leg fails', () => {
    expect(quoteOutageReason([failed(PAUSED_ERROR), failed(PAUSED_ERROR)])).toBe('maker: paused');
  });

  it('reads the reason off the rendered message when viem did not decode one', () => {
    expect(quoteOutageReason([failed(MESSAGE_ONLY_ERROR)])).toBe('maker: paused');
  });

  it('takes ONLY the reason line, not the Contract Call sections viem appends', () => {
    // `.` does not cross newlines, so the fallback stops at end-of-line — the
    // note can never bloat with addresses/args. Pinned because it is a silent
    // property of the regex, not something the code says out loud.
    const noisy = new Error([
      'The contract function "makerQuoteExactInput" reverted with the following reason:',
      'maker: paused',
      '',
      'Contract Call:',
      '  address:   0x80c74517BCC2D67fFE02D3ED886796272F647210',
      '  function:  makerQuoteExactInput(address tokenIn, address tokenOut, uint256 amountIn)',
      '  args:      (0x3bd359…, 0x754704…, 48000000000000000000)',
    ].join('\n'));
    expect(quoteOutageReason([failed(noisy)])).toBe('maker: paused');
  });

  it('is silent while ANY leg still quotes — one quiet market is not an outage', () => {
    expect(quoteOutageReason([failed(PAUSED_ERROR), ok])).toBeNull();
    expect(quoteOutageReason([])).toBeNull(); // references cold: not the venue's fault
  });

  it('reports the DOMINANT reason, and falls back rather than throwing on an opaque error', () => {
    expect(quoteOutageReason([failed(PAUSED_ERROR), failed(PAUSED_ERROR), failed(new Error('socket hang up'))]))
      .toBe('maker: paused');
    expect(quoteOutageReason([failed(undefined)])).toBe('call failed');
    expect(quoteOutageReason([failed({ cause: { cause: null } })])).toBe('call failed');
  });
});

describe('createQuoteOutageReporter', () => {
  const stub = () => {
    const notes: { code: string; msg: string }[] = [];
    return { notes, ctx: { note: (code: string, msg: string) => { notes.push({ code, msg }); } } as any };
  };

  it('notes once per distinct reason, announces recovery, and re-arms', () => {
    const { notes, ctx } = stub();
    const report = createQuoteOutageReporter('Metric');

    // Block-triggered quoting must not turn one event into a stream of notes.
    expect(report(ctx, [failed(PAUSED_ERROR)])).toBe(true);
    expect(report(ctx, [failed(PAUSED_ERROR)])).toBe(true);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ code: 'venue.quote.unavailable' });
    expect(notes[0].msg).toContain('maker: paused');

    // a CHANGED reason is a different event and earns its own note.
    report(ctx, [failed(new Error('reverted with the following reason:\noracle stale'))]);
    expect(notes).toHaveLength(2);
    expect(notes[1].msg).toContain('oracle stale');

    // recovery is ANNOUNCED — an adapter can only append, so silence here would
    // leave a stale warning standing (the reference-starvation lesson, 6c3cf5b).
    expect(report(ctx, [ok])).toBe(false);
    expect(notes).toHaveLength(3);
    expect(notes[2].code).toBe('venue.quote.recovered');
    expect(notes[2].msg).toContain('oracle stale');

    // and a fresh outage is on the record again, not swallowed by the old one.
    report(ctx, [failed(PAUSED_ERROR)]);
    expect(notes.map((n) => n.code)).toEqual([
      'venue.quote.unavailable', 'venue.quote.unavailable', 'venue.quote.recovered', 'venue.quote.unavailable',
    ]);
  });

  it('stays silent on an empty round — no calls is not an outage', () => {
    const { notes, ctx } = stub();
    const report = createQuoteOutageReporter('POE');
    expect(report(ctx, [])).toBe(false);
    expect(notes).toEqual([]);
  });

  it('never lets a canceled result consume warning or recovery state', () => {
    const { notes, ctx } = stub();
    const report = createQuoteOutageReporter('Venue');
    const controller = new AbortController(); controller.abort();
    const canceled = { ...ctx, quoteSignal: controller.signal };
    expect(() => report(canceled, [failed(PAUSED_ERROR)])).toThrow();
    report(ctx, [failed(PAUSED_ERROR)]);
    expect(notes.map((n) => n.code)).toEqual(['venue.quote.unavailable']);
    expect(() => report(canceled, [ok])).toThrow();
    report(ctx, [ok]);
    expect(notes.map((n) => n.code)).toEqual(['venue.quote.unavailable', 'venue.quote.recovered']);
  });

  it.each([false, true])('reports the whole demand once regardless of completion order (failure first: %s)', (failureFirst) => {
    const { notes, ctx } = stub();
    const report = createQuoteOutageReporter('Venue');
    report(ctx, [failed(PAUSED_ERROR)]);
    notes.length = 0;
    const batch = new QuoteHealthBatch(ctx);
    for (const plan of failureFirst ? [0, 1] : [1, 0]) {
      expect(report({ ...ctx, quoteHealth: batch.forPlan(plan) }, plan === 0 ? [failed(PAUSED_ERROR)] : [ok])).toBe(plan === 0);
      expect(notes).toEqual([]);
    }
    batch.commit(); batch.commit();
    expect(notes.map((n) => n.code)).toEqual(['venue.quote.recovered']);
  });

  it('selects a stable outage reason from plan order instead of response order', () => {
    const { notes, ctx } = stub();
    const report = createQuoteOutageReporter('Venue');
    const batch = new QuoteHealthBatch(ctx);
    report({ ...ctx, quoteHealth: batch.forPlan(1) }, [failed(new Error('unavailable'))]);
    report({ ...ctx, quoteHealth: batch.forPlan(0) }, [failed(PAUSED_ERROR)]);
    expect(notes).toEqual([]);
    batch.commit();
    expect(notes).toHaveLength(1);
    expect(notes[0].msg).toContain('all 2 legs failed with "maker: paused"');
  });

  it('does not apply health collected before a deadline when the frame is canceled', () => {
    const { notes, ctx } = stub();
    const controller = new AbortController();
    const frame = { ...ctx, quoteSignal: controller.signal };
    const batch = new QuoteHealthBatch(frame);
    const report = createQuoteOutageReporter('Venue');
    report({ ...frame, quoteHealth: batch.forPlan(0) }, [failed(PAUSED_ERROR)]);
    controller.abort();
    expect(() => batch.commit()).toThrow();
    expect(notes).toEqual([]);
    report(ctx, [failed(PAUSED_ERROR)]);
    expect(notes.map((n) => n.code)).toEqual(['venue.quote.unavailable']);
  });
});

describe('outage notes bypass the window-wide dedupe', () => {
  const stub = () => {
    const notes: { code: string; msg: string; repeatable?: boolean }[] = [];
    return { notes, ctx: { note: (code: string, msg: string, opts?: { repeatable?: boolean }) => { notes.push({ code, msg, repeatable: opts?.repeatable }); } } as any };
  };

  it('marks both transitions repeatable, so the same outage after a recovery is not swallowed', () => {
    // The core dedupes adapter notes against the whole window. ThogAMM went
    // "maker: stale" → healed → "maker: stale" (2026-09-30) and the second
    // note was dropped as a repeat of the first, so the backstop called it
    // unexplained and the dashboard listed it MISSING.
    const { notes, ctx } = stub();
    const report = createQuoteOutageReporter('ThogAMM');
    report(ctx, [failed(PAUSED_ERROR)]);
    report(ctx, [ok]);
    report(ctx, [failed(PAUSED_ERROR)]);
    expect(notes.map((n) => [n.code, n.repeatable])).toEqual([
      ['venue.quote.unavailable', true], ['venue.quote.recovered', true], ['venue.quote.unavailable', true],
    ]);
    expect(notes[0].msg).toBe(notes[2].msg);
  });
});

describe('createQuoteOutageLatch', () => {
  const stub = () => {
    const notes: { code: string; msg: string }[] = [];
    return { notes, ctx: { note: (code: string, msg: string) => { notes.push({ code, msg }); } } as any };
  };
  const THIN = { reason: 'no side fills $100', msg: 'Clober quotes unavailable — no side fills $100 (nearest −7484 bps)' };

  it('keys on the reason, not the drifting message, and announces the heal', () => {
    const { notes, ctx } = stub();
    const report = createQuoteOutageLatch('Clober');
    report(ctx, THIN);
    report(ctx, { ...THIN, msg: 'Clober quotes unavailable — no side fills $100 (nearest −7390 bps)' });
    expect(notes.map((n) => n.msg)).toEqual([THIN.msg]);
    report(ctx, null);
    expect(notes.at(-1)).toEqual({ code: 'venue.quote.recovered', msg: 'Clober quoting again (was "no side fills $100")' });
    report(ctx, null);
    expect(notes).toHaveLength(2);
  });

  it('treats `undefined` as no verdict: it neither explains nor heals', () => {
    const { notes, ctx } = stub();
    const report = createQuoteOutageLatch('Clober');
    report(ctx, undefined);
    expect(notes).toEqual([]);
    report(ctx, THIN);
    report(ctx, undefined); // references went cold: the outage stays on the record
    expect(notes.map((n) => n.code)).toEqual(['venue.quote.unavailable']);
  });

  it('stages through the core batch, so a discarded frame never moves it', () => {
    const { notes, ctx } = stub();
    const report = createQuoteOutageLatch('Clober');
    const discarded = new QuoteHealthBatch(ctx);
    report({ ...ctx, quoteHealth: discarded.forPlan(0) }, THIN);
    expect(notes).toEqual([]); // never committed: superseded frame
    const kept = new QuoteHealthBatch(ctx);
    report({ ...ctx, quoteHealth: kept.forPlan(0) }, THIN);
    kept.commit();
    expect(notes.map((n) => n.code)).toEqual(['venue.quote.unavailable']);
  });
});
