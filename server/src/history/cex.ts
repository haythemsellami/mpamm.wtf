import { createInflateRaw, crc32 } from 'node:zlib';
import { createInterface } from 'node:readline';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pairOf, assetOf, TOKENS, wrapBasisFor, isStableCross, stableLegBooks, type Pair } from '@shared';
import { config } from '../config.js';

/**
 * HISTORICAL CEX price series — the data source for venue-lifetime markouts.
 *
 * Live markouts age against the in-memory mid ring; historical fills need the
 * pair's CEX mid at second precision at times long past. Both exchanges publish
 * it, keylessly:
 *  - Bybit: daily ORDERBOOK archives (quote-saver.bycsi.com, the `orderbook.200`
 *    WS stream) replayed to a BBO-mid curve — the base series for MON AND the
 *    stable cross (USDCUSDT, USD1USDT) of Bybit-based pairs. A mid, not a trade
 *    print, on purpose: MONUSDT's 0.00001 tick is ~3.5bp at $0.03, and the last
 *    trade sits on whichever side the flow hit — flow correlated with the fill
 *    being marked. The public trade dumps this replaced marked T+0 ~+1.5bp
 *    above the live 100ms BBO-mid ring (4,208 live-marked MON/USDC fills,
 *    2026-09-29); the book mid agrees within 0.05bp at every horizon.
 *  - Binance: 1-SECOND klines via the geo-unrestricted data mirror (the base
 *    series for BTC/ETH; a last trade, but on a 0.01 tick that's ~0.001bp).
 * Binance-side cross (USDCUSDT, 0.00001 tick) and wrap (WBTCBTC) legs move
 * ~bps per hour, so 1-minute klines are ample for them (<0.1bp over 60s).
 *
 * All lookups are CARRY-FORWARD with a staleness cap: `at(t)` returns the last
 * price at-or-before t, or null when no print exists within `staleMs` — a gap
 * yields a null markout (excluded), never a fabricated one.
 */

export interface StepSeries { at(t: number): number | null }

const STALE_BASE_MS = 120_000;  // base leg: book mids/1s klines — 2min gap ⇒ null
const STALE_SLOW_MS = 30 * 60_000; // cross/wrap legs: 1m klines or a quiet stable book

function makeSeries(ts: number[], px: number[], staleMs: number): StepSeries {
  return {
    at(t: number): number | null {
      // binary search: last index with ts[i] <= t
      let lo = 0, hi = ts.length - 1, ans = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (ts[mid] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
      if (ans < 0 || t - ts[ans] > staleMs) return null;
      return Number.isNaN(px[ans]) ? null : px[ans]; // NaN: source unavailable from ts[ans]
    },
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function fetchJson(url: string): Promise<any> {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0]}`);
      return await r.json();
    } catch (e) {
      if (i >= 4) throw e;
      await sleep(500 * (i + 1));
    }
  }
}

/** Binance klines (data mirror) → StepSeries of closes stamped at close time. */
export async function binanceKlineSeries(symbol: string, interval: '1s' | '1m', fromMs: number, toMs: number): Promise<StepSeries> {
  const { ts, px } = await binanceKlineCloses(symbol, interval, fromMs, toMs);
  return makeSeries(ts, px, interval === '1s' ? STALE_BASE_MS : STALE_SLOW_MS);
}

/** The raw points behind binanceKlineSeries: every kline's close, stamped at
 *  its close time. The staleness cap is the reader's. */
async function binanceKlineCloses(symbol: string, interval: '1s' | '1m', fromMs: number, toMs: number): Promise<{ ts: number[]; px: number[] }> {
  const ts: number[] = [], px: number[] = [];
  let start = fromMs;
  while (start < toMs) {
    const rows: any[] = await fetchJson(
      `${config.binanceRest}/api/v3/klines?symbol=${symbol}&interval=${interval}&startTime=${start}&endTime=${toMs}&limit=1000`);
    if (!rows.length) break;
    for (const k of rows) { ts.push(Number(k[6])); px.push(parseFloat(k[4])); } // closeTime, close
    const lastOpen = Number(rows[rows.length - 1][0]);
    if (lastOpen <= start && rows.length < 1000) break;
    start = lastOpen + (interval === '1s' ? 1_000 : 60_000);
    if (rows.length < 1000 && start < toMs) break; // exchange has no more data in range
    await sleep(config.backfillPaceMs);
  }
  return { ts, px };
}

// ── Bybit daily orderbook archives → BBO-mid series ─────────────────────────

const dumpDir = () => {
  const d = process.env.HIST_CACHE_DIR ?? join(tmpdir(), 'mpamm-cex-dumps');
  mkdirSync(d, { recursive: true });
  return d;
};

/** Bybit's keyless historical-data host publishes each spot symbol's
 *  `orderbook.200` WS stream (snapshot + deltas, ~10ms) as ONE daily zip the
 *  next day (~00:00–00:02 UTC). Days are UTC; each file starts with a snapshot a few
 *  seconds after midnight and runs a few seconds past the next one. */
const bybitBookUrl = (symbol: string, day: string) =>
  `https://quote-saver.bycsi.com/orderbook/spot/${symbol}/${day}_${symbol}_ob200.data.zip`;
/** the day REDUCED to its BBO-mid curve — ~2 MB vs ~200 MB of raw book
 *  messages, so every venue × market remark of that day shares one download.
 *  Raw points only: the staleness cap is the READER's (bybitBookMidSeries), so
 *  one cached day serves a base leg and a cross leg with different caps. */
const bookMidPath = (symbol: string, day: string) => join(dumpDir(), `${symbol}_${day}.bbo-mid.csv`);
/** a carry-forward point is re-emitted at least this often while messages
 *  arrive, so an unchanged mid on a ticking book never reads as stale. A book
 *  that doesn't change at all publishes NOTHING, though — see the cross leg's
 *  cap in pairMidSeries. */
const BOOK_HEARTBEAT_MS = 5_000;

/** true when the day's archive is published (HEAD, no body) — lets a multi-day
 *  request defer BEFORE downloading any file (the next day's file is what's
 *  usually missing). Non-404 probe failures return true: the GET decides, a
 *  flaky HEAD must not fabricate an "unpublished" verdict. */
async function bybitBookExists(symbol: string, day: string): Promise<boolean> {
  if (existsSync(bookMidPath(symbol, day))) return true;
  try {
    const r = await fetch(bybitBookUrl(symbol, day), { method: 'HEAD', signal: AbortSignal.timeout(15_000) });
    return r.status !== 404;
  } catch {
    return true;
  }
}

/** Streams a single-entry zip's payload straight into inflateRaw — no unzip
 *  binary on the host (alpine image), no 200 MB temp file — and verifies the
 *  entry against the zip's CENTRAL DIRECTORY afterwards. inflateRaw alone
 *  checks only the deflate stream: a body cut off after it, or a corruption
 *  that still inflates, would pass. The archives set the data-descriptor flag
 *  (local header sizes zeroed), so the directory at the end of the body is the
 *  only place the entry's CRC-32 and size live; `strip` keeps the body's tail
 *  for it, `tap` hashes what inflated, and `verify()` must pass before any of
 *  it is trusted. A missing/garbled directory (a truncated body) throws. */
function zipEntryReader(label: string) {
  const TAIL = 64 * 1024; // EOCD (+≤64KiB comment) and a one-entry directory
  let head: Buffer | null = Buffer.alloc(0);
  let tail = Buffer.alloc(0), bodyBytes = 0;
  let crc = 0, size = 0;
  const strip = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bodyBytes += chunk.length;
      tail = tail.length + chunk.length <= 2 * TAIL ? Buffer.concat([tail, chunk]) : Buffer.concat([tail, chunk]).subarray(-TAIL);
      if (!head) return cb(null, chunk);
      head = Buffer.concat([head, chunk]);
      if (head.length < 30) return cb();
      if (head.readUInt32LE(0) !== 0x04034b50) return cb(new Error(`${label}: not a zip`));
      const method = head.readUInt16LE(8);
      if (method !== 8) return cb(new Error(`${label}: zip method ${method} unsupported`));
      const start = 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
      if (head.length < start) return cb();
      const rest = head.subarray(start);
      head = null;
      cb(null, rest);
    },
  });
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) { crc = crc32(chunk, crc); size += chunk.length; cb(null, chunk); },
  });
  const verify = () => {
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error(`${label}: zip directory missing (truncated body?)`);
    if (tail.readUInt16LE(eocd + 10) !== 1) throw new Error(`${label}: expected a single-entry zip`);
    const cd = tail.readUInt32LE(eocd + 16) - (bodyBytes - tail.length); // directory offset → tail index
    if (cd < 0 || cd + 46 > eocd || tail.readUInt32LE(cd) !== 0x02014b50) throw new Error(`${label}: zip directory unreadable`);
    const wantCrc = tail.readUInt32LE(cd + 16), wantSize = tail.readUInt32LE(cd + 24);
    if (wantSize === 0xffffffff) throw new Error(`${label}: zip64 entry unsupported`);
    if (wantCrc !== crc >>> 0 || wantSize !== size) throw new Error(`${label}: zip CRC/size mismatch (corrupt download)`);
  };
  return { strip, tap, verify };
}

/** Bybit writes every price/size as a plain decimal STRING. Matched
 *  strictly, not via Number(), which coerces '' / null / [] to 0 (a silent
 *  level delete), true to 1 and '0x1f' to 31. */
const DECIMAL = /^\d+(\.\d+)?$/;
const ZERO = /^0+(\.0+)?$/;

/** `[[price, size], …]` as numbers — price > 0, size ≥ 0 (0 = remove the
 *  level), both decimal strings — or throws via `bad`. The converted values
 *  are checked too: an overlong digit string becomes Infinity, and a nonzero
 *  size can underflow to 0 — a silent delete, unless it was written as 0. */
function bookLevels(raw: unknown, bad: (why: string) => Error): Array<[number, number]> {
  if (!Array.isArray(raw)) throw bad('levels not an array');
  return raw.map((lv) => {
    const [p, sz] = Array.isArray(lv) && lv.length >= 2 ? lv : [];
    if (typeof p !== 'string' || !DECIMAL.test(p) || typeof sz !== 'string' || !DECIMAL.test(sz)) throw bad(`bad level ${JSON.stringify(lv)}`);
    const P = Number(p), S = Number(sz);
    if (!(Number.isFinite(P) && P > 0) || !Number.isFinite(S) || (S === 0 && !ZERO.test(sz))) throw bad(`bad level ${JSON.stringify(lv)}`);
    return [P, S];
  });
}
/** a JSON integer field (ms timestamp, update id) — a real number, never a
 *  coerced string/null. */
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** Replays one day's book messages and returns its BBO-mid curve over
 *  [dayStart, dayEnd), stamped with Bybit's send time (`ts` — what the live
 *  feed receives, not the matching-engine `cts`). Throws on any unparseable
 *  line or a gap in the update id `u` (+1 per delta, re-based by each
 *  snapshot): deltas are absolute per level, so a missing one corrupts the
 *  book until the next snapshot (the archive has ~2 per day). Book order is
 *  FILE order (= `u` order); `ts` only orders the emitted points, so a
 *  regressed `ts` is applied but not emitted (none in 900k real messages). */
export async function reduceBookMids(lines: AsyncIterable<string>, symbol: string, dayStart: number): Promise<{ ts: number[]; px: number[] }> {
  const dayEnd = dayStart + 86_400_000;
  const topic = `orderbook.200.${symbol}`;
  const bids = new Map<number, number>(), asks = new Map<number, number>();
  let bb = 0, ba = Infinity, lastMid = NaN, lastT = -Infinity;
  const ts: number[] = [], px: number[] = [];
  const recompute = () => {
    bb = 0; for (const p of bids.keys()) if (p > bb) bb = p;
    ba = Infinity; for (const p of asks.keys()) if (p < ba) ba = p;
  };
  let synced = false, lastU = NaN; // deltas only mean something on top of a snapshot
  for await (const line of lines) {
    if (!line) continue;
    // validate the WHOLE message before touching the book: a parseable but
    // malformed record applied first would leak into every later mid.
    const m = JSON.parse(line);
    const bad = (why: string) => new Error(`bybit book archive ${symbol}: ${why} in ${String(line).slice(0, 80)}`);
    if (m?.topic !== topic || !m.data) throw bad('unexpected message');
    if (m.type !== 'snapshot' && m.type !== 'delta') throw bad(`unknown type ${String(m.type)}`);
    if (!isInt(m.ts) || m.ts <= 0) throw bad('bad ts');
    const t = m.ts;
    const b = bookLevels(m.data.b, bad), a = bookLevels(m.data.a, bad);
    if (!isInt(m.data.u)) throw bad('bad update id');
    const u = m.data.u;
    let dirty = m.type === 'snapshot';
    if (dirty) { bids.clear(); asks.clear(); synced = true; }
    else if (!synced) continue;
    else if (u !== lastU + 1) throw bad(`update id gap ${lastU} → ${u}`);
    lastU = u;
    for (const [P, S] of b) {
      if (S === 0) { bids.delete(P); if (P === bb) dirty = true; } else { bids.set(P, S); if (P > bb) bb = P; }
    }
    for (const [P, S] of a) {
      if (S === 0) { asks.delete(P); if (P === ba) dirty = true; } else { asks.set(P, S); if (P < ba) ba = P; }
    }
    if (dirty) recompute();
    // the file overlaps its neighbours by a few seconds — keep only its own day
    // so concatenated days stay sorted for makeSeries' binary search.
    if (!(t >= dayStart && t < dayEnd) || t < lastT) continue;
    // One-sided/crossed: no honest mid. Record the outage as a NaN point
    // (makeSeries reads it as null) so the last mid isn't carried through it;
    // the next valid mid differs from NaN, so it is emitted at once.
    if (!(bb > 0 && ba < Infinity && bb < ba)) { // an empty ask side leaves ba = Infinity
      if (!Number.isNaN(lastMid)) { ts.push(t); px.push(NaN); lastMid = NaN; lastT = t; }
      continue;
    }
    const mid = bb + (ba - bb) / 2; // never overflows: 0 < bb < ba, both finite
    if (mid !== lastMid || t - lastT >= BOOK_HEARTBEAT_MS) { ts.push(t); px.push(mid); lastMid = mid; lastT = t; }
  }
  return { ts, px };
}

/** Recently parsed days, keyed by cache path. The remark calls pairMidSeries
 *  per venue × market × day and each call reads D−1..D+1 for the base AND the
 *  cross, so without this every call re-parses ~6 cached files on the event
 *  loop the quote loop shares. ~1 MB per parsed day; a handful covers a walk. */
const BOOK_DAY_MEMO = 8;
const bookDayMemo = new Map<string, { ts: number[]; px: number[] }>();
function memoBookDay(path: string, pts: { ts: number[]; px: number[] }) {
  bookDayMemo.delete(path); bookDayMemo.set(path, pts); // most recent last
  while (bookDayMemo.size > BOOK_DAY_MEMO) bookDayMemo.delete(bookDayMemo.keys().next().value!);
  return pts;
}

/** One day's BBO-mid curve — from the reduced cache, else downloaded, replayed
 *  and cached (write-then-rename: a crash never leaves a truncated cache).
 *  Null = not published yet. */
async function bybitBookDay(symbol: string, day: string): Promise<{ ts: number[]; px: number[] } | null> {
  const path = bookMidPath(symbol, day);
  const hit = bookDayMemo.get(path);
  if (hit) return memoBookDay(path, hit);
  if (!existsSync(path)) {
    const r = await fetch(bybitBookUrl(symbol, day), { signal: AbortSignal.timeout(600_000) });
    if (r.status === 404) return null;
    if (!r.ok || !r.body) throw new Error(`bybit book archive ${r.status} for ${symbol} ${day}`);
    const zip = zipEntryReader(`bybit book archive ${symbol} ${day}`);
    const inflate = createInflateRaw();
    // pipeline() carries every stage's error into `done`; readline does not
    // forward input errors, so both are awaited together.
    const done = pipeline(Readable.fromWeb(r.body as any), zip.strip, inflate, zip.tap);
    const lines = createInterface({ input: zip.tap, crlfDelay: Infinity });
    let pts: { ts: number[]; px: number[] };
    try { [pts] = await Promise.all([reduceBookMids(lines, symbol, Date.parse(`${day}T00:00:00Z`)), done]); }
    catch (e) { zip.tap.destroy(); throw e; } // a bad line must also stop the download
    zip.verify(); // before the curve is cached or used
    // a valid zip with no in-day two-sided book (e.g. no snapshot) is not
    // "published": cached empty, every later read would defer on it forever.
    if (!pts.ts.length) throw new Error(`bybit book archive ${symbol} ${day}: replayed to no in-day BBO — unusable archive`);
    let out = '';
    for (let i = 0; i < pts.ts.length; i++) out += `${pts.ts[i]},${pts.px[i]}\n`;
    writeFileSync(path + '.part', out);
    renameSync(path + '.part', path);
    return memoBookDay(path, pts);
  }
  const ts: number[] = [], px: number[] = [];
  for (const row of (await readFile(path, 'utf8')).split('\n')) {
    const c = row.indexOf(',');
    if (c < 0) continue;
    ts.push(Number(row.slice(0, c))); px.push(Number(row.slice(c + 1))); // "NaN" = outage
  }
  return memoBookDay(path, { ts, px });
}

/** BBO-mid series for [fromMs, toMs) from Bybit's daily orderbook archives —
 *  the SAME quantity the live reference reads (BybitFeed.mid()/crossMid() are
 *  BBO mids), for the base leg and the stable cross alike, carried forward up
 *  to `staleMs`. Null when a needed day isn't published yet — the caller
 *  defers rather than fabricating. */
export async function bybitBookMidSeries(symbol: string, fromMs: number, toMs: number, staleMs = STALE_BASE_MS): Promise<StepSeries | null> {
  const days: string[] = [];
  for (let t = Math.floor(fromMs / 86_400_000) * 86_400_000; t < toMs; t += 86_400_000) days.push(new Date(t).toISOString().slice(0, 10));
  for (const day of days) if (!(await bybitBookExists(symbol, day))) return null; // fail fast
  const ts: number[] = [], px: number[] = [];
  for (const day of days) { // chronological — makeSeries binary-searches the concatenation
    const pts = await bybitBookDay(symbol, day);
    if (!pts) return null;
    for (let i = 0; i < pts.ts.length; i++) {
      const t = pts.ts[i];
      if (t >= fromMs && t < toMs) { ts.push(t); px.push(pts.px[i]); }
    }
  }
  if (!ts.length) return null;
  return makeSeries(ts, px, staleMs);
}

// ── pair-terms mid series (base × wrap ÷ quote leg — same construction as live) ──

/** an ASSET's own USDT-terms series at second precision — Binance 1s klines, or
 *  Bybit's orderbook BBO mid for assets Binance doesn't list (MON). Null = the
 *  archive for part of the window isn't published yet. */
async function assetUsdtSeries(assetKey: string, fromMs: number, toMs: number): Promise<StepSeries | null> {
  const a = assetOf(assetKey);
  if (!a || a.cex === 'kraken') return null;
  return a.cex === 'binance'
    ? binanceKlineSeries(a.cexSymbol, '1s', fromMs - STALE_BASE_MS, toMs)
    : bybitBookMidSeries(a.cexSymbol, fromMs - STALE_BASE_MS, toMs, STALE_BASE_MS);
}

// ── an asset's USD price over one closed day (history replays) ───────────────

/** One asset's USD price across one UTC day. Unlike a StepSeries it always
 *  answers: a fill has to be valued, where a markout can be left out. */
export interface DayPrices { at(t: number): number }

/** How long after a day closes its Bybit archive may still be on its way.
 *  The file is published the next day, usually within minutes of midnight
 *  and at times hours later; one still missing after this is not coming. */
const ARCHIVE_PUBLISH_GRACE_MS = 3 * 86_400_000;

/** Two kline closes further apart than this are not joined by a line: the
 *  exchange was down in between, and the last close before it is carried. */
const KLINE_JOIN_MS = 2 * 60_000;

/**
 * An asset's USD price over one CLOSED UTC day, from the same archives as the
 * markout series: what a history replay values a crypto-quoted fill with. A
 * replay decodes a day long after it traded, and the live reference it used
 * to take the price from is the price at replay time (BTR's lifetime
 * backfill, run 2026-11-16, valued its October MON- and ETH-quoted fills
 * 24.5% low: MON had halved since).
 *
 * The same quantity as the live `assetUsd`: the asset's own book in USDT
 * terms, USDT taken as $1.
 *  - Bybit (MON): the day's whole BBO-mid curve, a point every few seconds at
 *    most, read as the last mid at or before t. It is the file the markouts
 *    already download, reduced to a few tens of thousands of points.
 *  - Binance: 1-MINUTE closes joined by straight lines. Seconds matter here
 *    (swaps bunch up in the very minutes a price runs: on 2026-10-14 the
 *    candle midpoint was 0.5% off for BTR's six MON/ETH fills), but 1-second
 *    klines are 87 requests per asset-day and a venue's lifetime is hundreds
 *    of them. A line between two closes has no lag, where the last close
 *    alone is 0–60s old and biased against the move.
 *
 * `at(t)` before the day's first price is that first price (a Bybit day
 * starts a few seconds after midnight). No staleness cap: through an exchange
 * outage the last price before it is still far nearer the fill than today's.
 *
 * Null: nothing archived will ever answer for this asset-day: a Kraken xStock
 * (no keyless archive), an asset its exchange did not list yet, or a Bybit day
 * still unpublished days after it closed. The caller keeps the live price and
 * says so.
 * Throws: the archive should answer and has not yet (a Bybit day not
 * published, a failed download). The caller holds and retries; it must not
 * fall back, or a closed day would be priced from today on a bad connection.
 */
export async function assetUsdDay(assetKey: string, day: string, nowMs = Date.now()): Promise<DayPrices | null> {
  const a = assetOf(assetKey);
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  if (!a || a.cex === 'kraken' || !Number.isFinite(dayStart)) return null;
  const dayEnd = dayStart + 86_400_000;
  let ts: number[], px: number[];
  if (a.cex === 'binance') {
    // klines are served as they close, so an empty closed day is a day the
    // symbol did not trade, not one still to come
    ({ ts, px } = await binanceKlineCloses(a.cexSymbol, '1m', dayStart, dayEnd - 1));
  } else {
    // A failed download is retried here before it is thrown: a throw pauses
    // the whole scan until its next retry tick, and one connect timeout to
    // the archive's CDN did exactly that to a rehearsal of this (2026-11-17).
    // Not the 404, which bybitBookDay returns as null: that is an answer.
    let pts: { ts: number[]; px: number[] } | null;
    for (let i = 0; ; i++) {
      try { pts = await bybitBookDay(a.cexSymbol, day); break; }
      catch (e) {
        if (i >= 2) throw e;
        await sleep(500 * (i + 1));
      }
    }
    if (!pts) {
      if (nowMs - dayEnd > ARCHIVE_PUBLISH_GRACE_MS) return null;
      throw new Error(`bybit book archive ${a.cexSymbol} ${day} is not published yet`);
    }
    // without the outage markers (NaN): the mid before one is carried over it
    ts = []; px = [];
    for (let i = 0; i < pts.ts.length; i++) if (pts.px[i] > 0) { ts.push(pts.ts[i]); px.push(pts.px[i]); }
  }
  if (!ts.length) return null;
  const join = a.cex === 'binance';
  return {
    at(t: number): number {
      let lo = 0, hi = ts.length - 1, ans = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (ts[mid] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
      if (ans < 0) return px[0];
      const next = ans + 1;
      if (!join || next >= ts.length || ts[next] - ts[ans] > KLINE_JOIN_MS) return px[ans];
      return px[ans] + (px[next] - px[ans]) * (t - ts[ans]) / (ts[next] - ts[ans]);
    },
  };
}

/** No matching Kraken xStock BBO archive is available. Minute candles or
 * underlying equity prices cannot reconstruct these live token-book marks. */
export function supportsHistoricalReference(market: string): boolean {
  const p = pairOf(market);
  if (p && isStableCross(p)) return stableLegHasHistory(p.base) && stableLegHasHistory(p.quote);
  return !!p && assetOf(p.base)?.cex !== 'kraken'
    && !(p.quoteKind === 'asset' && assetOf(p.quote)?.cex === 'kraken');
}

/** A stable leg's USDT-terms price has a keyless history when every book it
 *  is read from is Binance's (USDC, USD1), or it has none (Tether's USDT0, 1).
 *  AUSD has none: Kraken keeps no keyless archive of AUSD/USD, so its stable
 *  crosses are live-only. */
function stableLegHasHistory(token: string): boolean {
  const books = stableLegBooks(token);
  return !!books && books.every((b) => b.cex === 'binance');
}

/** A stable leg's USDT-terms series over [fromMs, toMs): Binance 1s closes,
 *  like a base leg, so every markout offset inside a minute reads its own
 *  second. Mirrors reference.ts usdtPerStable. */
async function stableUsdtSeries(token: string, fromMs: number, toMs: number): Promise<StepSeries | null> {
  const books = stableLegBooks(token);
  if (!books || !stableLegHasHistory(token)) return null;
  if (!books.length) return { at: () => 1 };
  return binanceKlineSeries(books[0].symbol, '1s', fromMs - STALE_BASE_MS, toMs);
}

/** A stable/stable market's mid: usdtPer(base) ÷ usdtPer(quote), like the live reference. */
async function stableCrossMidSeries(pair: Pair, fromMs: number, toMs: number): Promise<StepSeries | null> {
  const base = await stableUsdtSeries(pair.base, fromMs, toMs);
  const quote = base ? await stableUsdtSeries(pair.quote, fromMs, toMs) : null;
  if (!base || !quote) return null;
  return {
    at(t: number): number | null {
      const b = base.at(t), q = quote.at(t);
      return b == null || q == null || !(q > 0) ? null : b / q;
    },
  };
}

/**
 * The pair's CEX mid at second precision over [fromMs, toMs), in the PAIR'S OWN
 * terms — identical construction to the live ReferenceRegistry (§5.5), sourced
 * from the exchanges' historical archives:
 *
 *   mid(t) = baseUSDT(t) × wrapBasis(t) ÷ quoteLeg(t)
 *
 * wrapBasis resolves PER PAIR (wrapBasisFor — cbBTC pairs are parity-overridden,
 * WBTC pairs use the real WBTCBTC curve). The quote leg is a stable's USDT cross
 * on the base's exchange — Binance 1m klines, or for Bybit-based pairs Bybit's
 * BBO mid, exactly what the live crossMid() reads — or, for ASSET-quoted pairs
 * (MON/ETH …), the quote asset's own series. Returns null when a required
 * source isn't available yet (e.g. yesterday's Bybit book archive) — the caller
 * defers, never fabricates.
 */
export async function pairMidSeries(market: string, fromMs: number, toMs: number): Promise<StepSeries | null> {
  const pair = pairOf(market);
  if (pair && isStableCross(pair)) return supportsHistoricalReference(market) ? stableCrossMidSeries(pair, fromMs, toMs) : null;
  const asset = pair ? assetOf(pair.base) : undefined;
  if (!pair || !asset || !supportsHistoricalReference(market)) return null;
  const pad = STALE_SLOW_MS; // lead-in so carry-forward has a value at fromMs

  const base = await assetUsdtSeries(pair.base, fromMs, toMs);
  if (!base) return null; // archive day not published yet

  const wrapSym = wrapBasisFor(pair);
  const wrap = wrapSym ? await binanceKlineSeries(wrapSym, '1m', fromMs - pad, toMs) : null;

  const quoteWrap = pair.quoteWrapBasisSymbol ? await binanceKlineSeries(pair.quoteWrapBasisSymbol, '1m', fromMs - pad, toMs) : null;
  let quote: StepSeries | null = null;
  let quoteNeeded = false;
  if (pair.quoteKind === 'asset') {
    quoteNeeded = true;
    quote = await assetUsdtSeries(pair.quote, fromMs, toMs);
    if (!quote) return null; // quote asset's archive missing (e.g. a MON book day)
  } else {
    const crossSym = TOKENS[pair.quote]?.usdtCross;
    if (crossSym) {
      quoteNeeded = true;
      if (asset.cex === 'binance') {
        quote = await binanceKlineSeries(crossSym, '1m', fromMs - pad, toMs);
      } else {
        // ONE source on every host, and the live one. This used to be Bybit 1m
        // klines falling back to Binance when api.bybit.com 403'd (US hosts),
        // so prod and local marked the same fill against different crosses
        // (1.0002 vs 1.00032 — 1.2bp on a 2026-09-29 Hanji fill), and Bybit's
        // kline close is a last trade on a 0.0001 tick (1bp steps) where the
        // live cross is the half-tick BBO mid. The book archive host is the
        // keyless data CDN, not the REST API.
        // The SLOW cap, not the base one: the archive records only changes, and
        // a stable cross's book can sit untouched for minutes (USD1USDT,
        // 2026-10-11: 17 gaps > 120s in the first 9h). The live crossMid()
        // serves its last BBO for as long as the socket is fresh, so a 120s cap
        // here would null marks that live gives a value — the same 30min cap
        // as the Binance-side 1m cross.
        quote = await bybitBookMidSeries(crossSym, fromMs - pad, toMs, STALE_SLOW_MS);
        if (!quote) return null; // cross day not published yet — defer, never peg
      }
    }
  }

  return {
    at(t: number): number | null {
      const b = base.at(t);
      if (b == null) return null;
      let v = b;
      if (wrapSym) { const w = wrap?.at(t); if (w == null) return null; v *= w; }
      if (quoteNeeded) { const q = quote?.at(t); if (q == null || q <= 0) return null; v /= q; }
      if (pair.quoteWrapBasisSymbol) { const w = quoteWrap?.at(t); if (w == null || w <= 0) return null; v /= w; }
      return v;
    },
  };
}
