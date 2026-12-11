// Boots server.ts over a deterministic stub DataSource. Used by parity-http.ts
// to run the SAME requests against two builds of the HTTP layer; carries no
// logic of its own. SERVER_SRC = the src dir under test.
import { EventEmitter } from 'node:events';
import { MARKETS } from '@shared';

Date.now = () => 1_788_000_000_000; // /api/bootstrap stamps `ts`
const src = process.env.SERVER_SRC!;
const { startServer } = await import(`${src}/server.ts`);

const rows = Array.from({ length: 120 }, (_, i) => ({
  venueId: ['poe', 'clober', 'bybit'][i % 3], market: MARKETS[0], sizeUsd: 100, bidBps: -80.31 + i, askBps: 25.47 + i,
  bidPx: 0.0262, askPx: 0.0265, spreadBps: 105.78, filledFull: true, feeBps: 23.97, ts: 1_788_327_311_464 + i,
}));
const fills = Array.from({ length: 300 }, (_, i) => ({ id: `poe-0x${i.toString(16)}-${i}`, venueId: 'poe', market: MARKETS[0], ts: 1_788_000_000_000 + i * 1000, usd: 10 + i }));
const volume = ['2026-11-01', '2026-11-02', '2026-11-03'].map((utcDay, i) => ({ utcDay, venueId: 'poe', usd: 1000 * (i + 1) }));
const state = { chainId: 143, block: 12_345, monUsd: 0.0262, monChangePct: -1.2, takerBps: 2, markets: [...MARKETS], sizesUsd: [100, 1000], quoteCadenceMs: 300, source: 'sim',
  venues: [{ id: 'poe', name: 'LFJ POE', color: { light: '#111', dark: '#eee' }, kind: 'amm', role: 'venue' }],
  notes: Array.from({ length: 30 }, (_, i) => ({ ts: 1 + i, level: 'warn', code: 'quote.head.fallback', msg: 'x'.repeat(200) })),
  realtime: { headBlock: 12_345, lagBlocks: 1 } };
const quote = { block: 12_345, monUsd: 0.0262, ts: 1, rows };
const source = Object.assign(new EventEmitter(), {
  mode: 'sim', start: async () => {}, stop: () => {},
  getState: () => state, getQuotes: () => quote, getFills: () => fills, getVolume: () => volume,
  queryFills: ({ limit }: { limit?: number }) => fills.slice(0, limit ?? 1000),
  leaderboard: async (days: number) => { if (days === 30) throw new Error('boom'); return { days, generatedAt: 1_788_000_000_000, rows: fills }; },
  markoutCurves: async (days: number) => ({ days, cells: fills }),
  quoteHistory: (market: string, size: number) => [{ ...quote, market, size }],
  quoteStats: (market: string, size: number) => ({ market, size, n: 3 }),
  gasSeries: () => ({ days: [], estimated: [] }),
  getDepth: (m: string) => (m === MARKETS[0] ? { market: m, asOfBlock: 1, ts: 1, json: JSON.stringify({ market: m, bids: rows }) } : undefined),
  watchDepth: (m: string, cb: (p: { json: string }) => void) => { const t = setTimeout(() => cb({ json: JSON.stringify({ market: m, n: 1 }) }), 20); return () => clearTimeout(t); },
});
if (process.env.PARITY_NOT_READY) (source as unknown as Record<string, unknown>).isReady = () => false;
const running = startServer(source) as { port?: number };
void running;
