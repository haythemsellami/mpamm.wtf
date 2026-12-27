import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import {
  QUOTE_STATS_REFRESH_MS,
  topicKey,
  type CompactQuoteHistory,
  type DailyVolume,
  type GasResponse,
  type MarketsResponse,
  type QuoteStatsResponse,
  type StreamEnvelope,
  type StreamTopic,
} from '@mpamm/shared';

const health = async (page: Page) => (await (await page.request.get('/api/health')).json()).stream;
/** The second fake (playwright.config.ts): every frame at revision 1, as the service serves once a proposal was replaced. */
const REVISION_1_ORIGIN = 'http://127.0.0.1:8895';
const QUOTE = /^\d+\.\d\d$/;
/** What the legend reads for a venue under a crosshair `seconds` back, which stays
 *  on the time under it: a quote, or a dash where the chart draws none. Only once
 *  the stream has drawn a few frames: before the chart first draws, its plot has no
 *  size, and the legend shows the live row. The plot spans the canvas less 10 px on
 *  the left and the price axis on the right (58 px for MON/USDC's prices). */
const quoteBack = async (page: Page, seconds: number) => {
  const block = async () => Number(await page.locator('[data-quote-block]').getAttribute('data-quote-block'));
  await expect(page.locator('[data-quote-block]')).toHaveAttribute('data-quote-block', /^\d+$/);
  const from = await block();
  await expect.poll(block).toBeGreaterThan(from + 3);
  const chart = (await page.locator('canvas[data-quote]').boundingBox())!;
  await page.mouse.move(chart.x + 10 + (chart.width - 68) * (1 - seconds / 60), chart.y + chart.height / 2);
  return page.locator('[data-legend-venue="poe"] > div').nth(1);
};
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    try {
      localStorage.setItem('pamm-tour-dismissed', '1');
    } catch {}
  });
});

for (const [tab, topics] of [
  ['markouts', 2],
  ['volume', 3],
  ['leaderboard', 1],
] as const) {
  test(`${tab} defers quote history until Execution is opened`, async ({ page }) => {
    const history: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/quotes/history') history.push(request.url());
    });
    const bootstrap = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/bootstrap' && response.ok());
    await page.goto(`/${tab}`);
    await bootstrap;
    await expect.poll(async () => (await health(page)).topics).toBe(topics);
    const initialRequests = history.length;
    expect(initialRequests).toBe(0);
    const quoteHistory = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/quotes/history' && response.ok());
    await page.getByRole('button', { name: /EXECUTION$/ }).click();
    await quoteHistory;
    await expect(page.getByText('ROLLING_STATS', { exact: true })).toBeVisible();
    await expect.poll(async () => (await health(page)).topics).toBe(3);
    const executionRequests = history.length;
    expect(executionRequests).toBeGreaterThan(0);
    const back = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/bootstrap' && response.ok());
    await page.getByRole('button', { name: new RegExp(`${tab.toUpperCase()}$`) }).click();
    await back;
    await expect.poll(async () => (await health(page)).topics).toBe(topics);
    const returnRequests = history.length - executionRequests;
    expect(returnRequests).toBe(0);
    await test.info().attach('history-requests.json', {
      body: JSON.stringify({ tab, initialRequests, executionRequests, returnRequests }),
      contentType: 'application/json',
    });
  });
}

test('two browser tabs share one socket, union selections, and keep every dashboard page working', async ({ context, page }) => {
  const errors: string[] = [];
  const failedApi: string[] = [];
  context.on('response', (response) => {
    if (new URL(response.url()).pathname.startsWith('/api/') && response.status() >= 400)
      failedApi.push(`${response.status()} ${response.url()}`);
  });
  context.on('page', (p) => p.on('pageerror', (e) => errors.push(e.message)));
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page.getByText('ROLLING_STATS', { exact: true })).toBeVisible();
  await expect.poll(async () => (await health(page)).topics).toBe(3);
  const other = await context.newPage();
  await other.goto('/');
  await expect(other.getByText('BID_ASK_DEPTH', { exact: true })).toBeVisible();
  await expect.poll(async () => (await health(page)).connections).toBe(1);
  await other.getByRole('button', { name: /^Asset pair/ }).click();
  await other.getByRole('option', { name: 'BTC/USDC', exact: true }).click();
  await expect.poll(async () => (await health(page)).topics).toBe(5);
  await other.getByRole('button', { name: /venues$/ }).click();
  await other.getByRole('option', { name: /Uniswap/i }).click();
  await expect(other.getByRole('option', { name: /Uniswap/i })).toHaveAttribute('aria-selected', 'true');
  await other.keyboard.press('Escape');
  await expect(other.getByText(/Uniswap.*0\.05%/i).first()).toBeVisible();
  await other.getByRole('button', { name: '$100k', exact: true }).click();
  await expect(other.getByRole('button', { name: '$100k', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await other.close();
  await expect.poll(async () => (await health(page)).topics).toBe(3);
  const paths = new Set<string>();
  page.on('request', (request) => paths.add(new URL(request.url()).pathname));
  await page.getByRole('button', { name: /VOLUME$/ }).click();
  await expect.poll(async () => (await health(page)).topics).toBe(3);
  await expect.poll(() => paths.has('/api/gas')).toBe(true);
  await page.getByRole('button', { name: /MARKOUTS$/ }).click();
  await expect(page.getByRole('button', { name: 'Pause the live tape' })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect.poll(async () => (await health(page)).connections).toBe(0);
  const restoredFills = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/fills' && response.ok());
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await restoredFills;
  await expect.poll(async () => (await health(page)).connections).toBe(1);
  await page.getByRole('button', { name: 'Pause the live tape' }).click();
  await expect(page.getByRole('button', { name: 'Resume the live tape' })).toBeVisible();
  await page.getByRole('button', { name: /LEADERBOARD$/ }).click();
  await expect.poll(async () => (await health(page)).topics).toBe(1);
  await expect.poll(() => [...paths].some((path) => path.startsWith('/api/analytics/'))).toBe(true);
  const wideWindow = page.waitForResponse(
    async (response) =>
      new URL(response.url()).pathname.startsWith('/api/analytics/') && response.ok() && (await response.json()).days === 30,
  );
  await page.getByRole('button', { name: '30D', exact: true }).click();
  await wideWindow;
  await page.getByRole('button', { name: /EXECUTION$/ }).click();
  await expect.poll(async () => (await health(page)).topics).toBe(3);
  await page.getByRole('button', { name: /Switch to .* theme/ }).click();
  expect(errors).toEqual([]);
  expect(failedApi).toEqual([]);
  await page.screenshot({ path: test.info().outputPath('desktop.png'), fullPage: true });
});

test('mobile and browsers without SharedWorker retain live quotes and reconnect after suspension', async ({ context, page }) => {
  await context.addInitScript(() => Object.defineProperty(window, 'SharedWorker', { value: undefined }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect.poll(async () => (await health(page)).connections).toBe(1);
  await page.getByLabel('Asset pair').selectOption('ETH/USDC');
  await page.getByLabel('Trade size', { exact: true }).selectOption('1000');
  await expect(page.getByLabel('Asset pair')).toHaveValue('ETH/USDC');
  await expect(page.getByText('ROLLING_STATS', { exact: true })).toBeVisible();
  await page.clock.install();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.fastForward(61_000);
  await expect.poll(async () => (await health(page)).connections).toBe(0);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(async () => (await health(page)).connections).toBe(1);
  await expect.poll(async () => (await health(page)).topics).toBe(3);
  await page.clock.setSystemTime(new Date());
  await page.clock.runFor(1000);
  await page.screenshot({ path: test.info().outputPath('mobile.png'), fullPage: true });
});

test('Execution renders advancing quote frames and records browser-local delivery and draw timings', async ({ page }) => {
  const count = 20;
  test.setTimeout(30_000);
  await page.goto('/?timing=1');
  await expect(page.locator('[data-quote-block]')).toBeVisible();
  await expect
    .poll(async () => page.evaluate(() => (window as any).__mpammTiming?.filter((s: any) => s.paintOpportunityAt).length ?? 0), {
      timeout: 15_000,
    })
    .toBeGreaterThanOrEqual(count);
  const samples = await page.evaluate(() => (window as any).__mpammTiming.filter((s: any) => s.paintOpportunityAt));
  // Coalescing can skip heights; a newer revision can revisit an earlier one.
  for (let i = 1; i < samples.length; i++) {
    expect(samples[i].revision).toBeGreaterThanOrEqual(samples[i - 1].revision);
    if (samples[i].revision === samples[i - 1].revision) expect(samples[i].block).toBeGreaterThanOrEqual(samples[i - 1].block);
  }
  for (const sample of samples) {
    expect(sample.decodedAt).toBeGreaterThanOrEqual(sample.receivedAt);
    expect(sample.drawnAt).toBeGreaterThanOrEqual(sample.decodedAt);
    expect(sample.paintOpportunityAt).toBeGreaterThanOrEqual(sample.drawnAt);
  }
});

test('Execution renders coalesced gaps, same-height replacements and ancestor rollbacks', async ({ context, page }) => {
  await context.addInitScript(() => Object.defineProperty(window, 'SharedWorker', { value: undefined }));
  const bootstrap = (await (await page.request.get('/api/bootstrap')).json()) as MarketsResponse;
  const base = bootstrap.state.block + 1;
  const venueId = bootstrap.state.venues.find((venue) => venue.role === 'venue')!.id;
  await page.route('**/api/bootstrap', (route) => route.fulfill({ json: bootstrap }));
  await page.route('**/api/quotes/history?*', (route) => route.fulfill({ json: [] }));
  let socket: WebSocketRoute | undefined;
  let topic: Extract<StreamTopic, { channel: 'quotes' }> | undefined;
  await page.routeWebSocket('**/stream', (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const subscription = JSON.parse(String(raw)) as { topics: StreamTopic[] };
      topic = subscription.topics.find((candidate) => candidate.channel === 'quotes');
    });
  });
  await page.goto('/?timing=1');
  await expect(page.locator('[data-quote-block]')).toBeVisible();
  await expect.poll(() => !!topic).toBe(true);
  const frames = [
    { block: base, revision: 0 },
    { block: base + 3, revision: 0 },
    { block: base + 3, revision: 1 },
    { block: base + 1, revision: 2 },
    { block: base + 6, revision: 2 },
  ];
  for (const [i, identity] of frames.entries()) {
    const ts = Date.now();
    const envelope: StreamEnvelope = {
      v: 2,
      epoch: 'replacement-fixture',
      topic: topicKey(topic!),
      seq: i + 1,
      message: {
        ch: 'quotes',
        data: {
          ...identity,
          blockHash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
          monUsd: 1,
          ts,
          rows: [
            {
              venueId,
              market: topic!.market,
              sizeUsd: topic!.sizeUsd,
              bidPx: 1,
              askPx: 1.001,
              bidBps: 0,
              askBps: 10,
              spreadBps: 10,
              feeBps: 0,
              filledFull: true,
              ts,
            },
          ],
        },
      },
    };
    socket!.send(JSON.stringify(envelope));
    await expect
      .poll(async () => page.evaluate(() => (window as any).__mpammTiming?.filter((s: any) => s.paintOpportunityAt).length ?? 0))
      .toBe(i + 1);
    await expect(page.locator('[data-quote-block]')).toHaveAttribute('data-quote-block', String(identity.block));
  }
  const samples = await page.evaluate(() => (window as any).__mpammTiming);
  expect(samples.map(({ block, revision }: any) => ({ block, revision }))).toEqual(frames);
  expect(new Set(samples.map((s: any) => `${s.revision}:${s.block}`)).size).toBe(frames.length);
  for (const sample of samples) {
    expect(sample.decodedAt).toBeGreaterThanOrEqual(sample.receivedAt);
    expect(sample.drawnAt).toBeGreaterThanOrEqual(sample.decodedAt);
    expect(sample.paintOpportunityAt).toBeGreaterThanOrEqual(sample.drawnAt);
  }
});

test('Execution replays quotes collected on other pages and loads shared five-minute statistics', async ({ page, context }) => {
  const quoteRequests: string[] = [];
  page.on('request', (request) => {
    if (/\/api\/quotes\/(history|stats)$/.test(new URL(request.url()).pathname)) quoteRequests.push(request.url());
  });
  await page.goto('/volume');
  await expect.poll(async () => (await health(page)).topics).toBe(3);
  const historyUrl = '/api/quotes/history?market=MON%2FUSDC&size=1000';
  const initial = await (await page.request.get(historyUrl)).json();
  const firstBlock = initial.at(-1).block;
  await expect
    .poll(async () => {
      const quotes = await (await page.request.get(historyUrl)).json();
      return quotes.at(-1)?.block ?? 0;
    })
    .toBeGreaterThanOrEqual(firstBlock + 8);
  expect(quoteRequests).toEqual([]);
  const replayResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/quotes/history' && response.ok());
  const statsResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/quotes/stats' && response.ok());
  await page.getByRole('button', { name: /EXECUTION$/ }).click();
  const replay = await (await replayResponse).json();
  const stats = await (await statsResponse).json();
  const duringAbsence = replay.frames.filter((q: { block: number }) => q.block > firstBlock && q.block <= firstBlock + 8);
  expect(duringAbsence.map((q: { block: number }) => q.block)).toEqual(Array.from({ length: 8 }, (_, i) => firstBlock + i + 1));
  expect(stats.windowMs).toBe(300_000);
  const reference = stats.rows.find((row: { venueId: string }) => row.venueId === 'bybit');
  expect(reference.n).toBeGreaterThanOrEqual(8);
  await expect
    .poll(async () => Number(await page.locator('[data-stats-venue="bybit"]').getAttribute('data-stats-n')))
    .toBeGreaterThanOrEqual(reference.n);
  await expect(page.locator('canvas[data-quote]')).toBeVisible();
  // LAG rides the same statistics: a venue's estimate, a dash without one,
  // and nothing on the reference's own row.
  const lagMs = (venueId: string) => stats.rows.find((row: { venueId: string }) => row.venueId === venueId)?.lagMs;
  expect([lagMs('poe'), lagMs('clober-vault'), lagMs('metric'), lagMs('bybit')]).toEqual([400, 1300, undefined, undefined]);
  const lag = (venueId: string) => page.locator(`[data-legend-venue="${venueId}"] [data-lag]`);
  await expect(lag('poe')).toHaveText('400ms');
  await expect(lag('clober-vault')).toHaveText('1.3s');
  await expect(lag('metric')).toHaveText('—');
  await expect(lag('bybit')).toHaveText('');

  // A new browser context has no local samples or shared worker. It must see
  // the existing server window immediately, rather than start its own count.
  const freshContext = await context.browser()!.newContext();
  try {
    const newcomer = await freshContext.newPage();
    await newcomer.goto(new URL('/', page.url()).href);
    await expect
      .poll(async () => Number(await newcomer.locator('[data-stats-venue="bybit"]').getAttribute('data-stats-n')))
      .toBeGreaterThanOrEqual(reference.n);
  } finally {
    await freshContext.close();
  }
  await page.screenshot({ path: test.info().outputPath('shared-execution-history.png'), fullPage: true });
});

test('the venue menu opens on screen wherever the controls row puts its trigger', async ({ page }) => {
  await page.goto('/');
  // its own row on phones, beside ASSET and SIZE with and without room to its right, the end of the row on desktop
  for (const width of [390, 560, 660, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.getByRole('button', { name: /venues$/ }).click();
    await expect(page.getByRole('combobox', { name: 'Filter venues' })).toBeFocused();
    const menu = (await page.getByRole('listbox', { name: 'Venues' }).boundingBox())!;
    const view = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollX }));
    // a menu past the right edge scrolls the whole page sideways to show the focused filter
    expect(view.scrollX, `page scrolled sideways at ${width}px`).toBe(0);
    expect(menu.x, `menu off the left edge at ${width}px`).toBeGreaterThanOrEqual(0);
    expect(menu.x + menu.width, `menu off the right edge at ${width}px`).toBeLessThanOrEqual(view.width);
    await page.keyboard.press('Escape');
  }
});

test('xStock references show token/USD conversion', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByLabel('Asset pair').selectOption('SPYx/USDC');
  await expect(page.getByText('Kraken Pro xStocks ($1B+)', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/live USDC\/USD mid/)).toBeVisible();
  await expect(page.getByText(/actual xStock token book on Kraken/)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('xstocks-mobile.png'), fullPage: true });
});

test('a venue that misses a block stays greyed with its age, and the timing overlay reports each hop', async ({ page }) => {
  test.setTimeout(30_000);
  await page.goto('/?timing=1');
  await expect(page.locator('[data-quote-block]')).toBeVisible();
  // The fake skips one venue every sixth block.
  const late = page.locator('[data-late]').first();
  await expect(late).toBeVisible({ timeout: 15_000 });
  await expect(late).toContainText('BLK');
  expect(Number(await late.getAttribute('data-late'))).toBeLessThanOrEqual(3);
  const overlay = page.locator('[data-timing-overlay]');
  await expect(overlay).toBeVisible();
  await expect(overlay.locator('[data-hop="receive → paint"]')).not.toContainText('—', { timeout: 15_000 });
  await expect(overlay.locator('[data-hop="proposal → paint"]')).not.toContainText('—');
});

test('the burn chart marks estimated days with ≈ and where exact gas begins', async ({ page, request }) => {
  const gas = (await (await request.get('/api/gas')).json()) as GasResponse;
  // The fake estimates its history up to a cutover 12 days back.
  expect(gas.exactFromUtc).toBeTruthy();
  const exactFrom = gas.exactFromUtc!;
  const days = ((await (await request.get('/api/volume')).json()) as DailyVolume[]).map((d) => d.utcDay);
  const first = days.findIndex((d) => d >= exactFrom);
  const at = new Date(`${exactFrom}T00:00:00Z`);
  const month = at.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }).toUpperCase();
  await page.goto('/volume');
  await expect(page.locator('[data-exact-from]')).toHaveText(`EXACT · ${month} ${at.getUTCDate()} →`);
  await expect(page.locator('[data-exact-from-brush]')).toHaveCount(1);
  await expect(page.getByText(`exact from ${exactFrom} · ≈ estimated earlier`)).toBeVisible();
  // The fake's history is shorter than the default window: one bar per day.
  const bars = page.locator('[data-burn-bars] > div');
  await expect(bars).toHaveCount(days.length);
  const tip = page.locator('[data-burn-tip]');
  await bars.nth(first - 1).hover();
  await expect(tip).toContainText(days[first - 1]);
  await expect(tip).toContainText('≈');
  await bars.nth(first).hover();
  await expect(tip).toContainText(days[first]);
  await expect(tip).toContainText('MON');
  await expect(tip).not.toContainText('≈');
});

test('a cold Execution load past a replacement asks once for its history and statistics and shows both', async ({ context, page }) => {
  const requests: { path: string; at: number }[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === '/api/quotes/history' || pathname === '/api/quotes/stats') requests.push({ path: pathname, at: Date.now() });
  });
  // Answered once the stream is subscribed, however slow the machine: no block
  // falls between the two, so a second request would be a duplicate.
  await page.route('**/api/quotes/history?*', async (route) => {
    const topics = async () => (await (await page.request.get(`${REVISION_1_ORIGIN}/api/health`)).json()).stream.topics;
    await expect.poll(topics).toBe(3);
    await route.continue();
  });
  const answer = (path: string) => page.waitForResponse((response) => new URL(response.url()).pathname === path && response.ok());
  const [bootstrap, history, stats] = [answer('/api/bootstrap'), answer('/api/quotes/history'), answer('/api/quotes/stats')];
  await page.goto(`${REVISION_1_ORIGIN}/`);
  const head = ((await (await bootstrap).json()) as MarketsResponse).quotes;
  expect(head).toMatchObject({ revision: 1, rows: [] });
  const { frames } = (await (await history).json()) as CompactQuoteHistory;
  expect(new Set(frames.map((q) => q.revision))).toEqual(new Set([1]));
  const summary = (await (await stats).json()) as QuoteStatsResponse;
  expect(summary.revision).toBe(1);
  const n = summary.rows.find((row) => row.venueId === 'bybit')!.n;
  await expect
    .poll(async () => Number(await page.locator('[data-stats-venue="bybit"]').getAttribute('data-stats-n')))
    .toBeGreaterThanOrEqual(n);
  // 20 s back is before the page opened: drawn from the history alone.
  await expect(await quoteBack(page, 20)).toHaveText(QUOTE);
  // The stream opened on the same revision and asked for neither again. The
  // statistics poll every 5 s; a second request before then is a duplicate.
  const first = Math.min(...requests.map((r) => r.at));
  expect(
    requests
      .filter((r) => r.at - first < QUOTE_STATS_REFRESH_MS - 500)
      .map((r) => r.path)
      .sort(),
  ).toEqual(['/api/quotes/history', '/api/quotes/stats']);
  expect(requests.filter((r) => r.path === '/api/quotes/history')).toHaveLength(1);
  const bare = await context.newPage();
  await bare.route('**/api/quotes/history?*', (route) => route.fulfill({ json: [] }));
  await bare.goto(`${REVISION_1_ORIGIN}/`);
  await expect(await quoteBack(bare, 20)).toHaveText('—');
});

test('an Execution load draws the blocks quoted while its stream was opening', async ({ context, page }) => {
  await context.addInitScript(() => Object.defineProperty(window, 'SharedWorker', { value: undefined }));
  const requests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/quotes/history') requests.push(request.url());
  });
  // Three seconds of blocks that neither the first answer nor the stream has.
  await page.routeWebSocket('**/stream', async (ws) => {
    await new Promise((opened) => setTimeout(opened, 3_000));
    ws.connectToServer();
  });
  await page.goto('/');
  // Two seconds back is amid them: a dash there if they were missed.
  await expect(await quoteBack(page, 2)).toHaveText(QUOTE);
  expect(requests).toHaveLength(2);
});

test('the top bar names the chain source', async ({ page, request }) => {
  // The service reports its own node (or fallback mode's hosted node).
  const rpc = (await (await request.get('/api/markets')).json()).state?.rpc;
  expect(rpc).toBeTruthy();
  await page.goto('/');
  await expect(page.locator('[data-quote-block], [data-tab]').first()).toBeVisible();
  const chip = page.getByRole('status', { name: /RPC healthy|No RPC endpoint|Primary RPC unhealthy/ });
  await expect(chip).toContainText('RPC OK');
});

test('?ui=v2 opens the v2 shell: its view, theme and flag survive the tabs and a reload', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/volume?ui=v2');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'Volume' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByText(/^Live at block [\d,]+$/)).toBeVisible();
  await page.getByRole('button', { name: 'Switch to Pro view' }).click();
  await page.getByRole('button', { name: 'Switch to Dark theme' }).click();
  await nav.getByRole('link', { name: 'Execution' }).click();
  await expect(page).toHaveURL(/\/\?ui=v2$/);
  await expect(page.locator('[data-quote-block]')).toHaveAttribute('data-quote-block', /^\d+$/);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Switch to Standard view' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Switch to Light theme' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(nav).toBeInViewport();
  await page.evaluate(() => window.scrollTo(0, 600));
  await nav.getByRole('link', { name: 'Markouts' }).click();
  await expect(page).toHaveURL(/\/markouts\?ui=v2$/);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await page.keyboard.press('Tab');
  await expect(page.locator('main :focus')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  expect(errors).toEqual([]);
  // The flag is the only way in: the saved view and theme don't bring v2 to v1's address.
  await page.goto('/volume');
  await expect(page.getByRole('button', { name: 'Switch to Standard view' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /VOLUME$/ })).toBeVisible();
});

test('v2 Volume: a bar narrows the breakdown to its day, and Pro hides a venue from the charts alone', async ({ page }) => {
  await page.goto('/volume?ui=v2');
  await expect(page.getByRole('heading', { level: 1, name: /^propAMMs traded \$[\d.]+[kM] in 30 days\.$/ })).toBeVisible();
  const bars = page.locator('main button[aria-label*=", $"]');
  await bars.last().click();
  const picked = (await bars.last().getAttribute('aria-label'))!.split(', ');
  await expect(page.getByRole('heading', { level: 2, name: picked[0], exact: true })).toBeVisible();
  await expect(page.getByText(`${picked[1]} in total`)).toBeVisible();
  await page.getByRole('button', { name: 'Show 30 days' }).click();
  await expect(page.getByRole('heading', { name: 'Who handled it' })).toBeVisible();

  await page.getByRole('button', { name: 'Switch to Pro view' }).click();
  const total = page.getByRole('row', { name: /^Total/ });
  const before = await total.innerText();
  const label = await bars.last().getAttribute('aria-label');
  await page.getByRole('group', { name: 'Show or hide venues' }).getByRole('button').first().click();
  await expect(page.getByRole('heading', { name: 'Share of shown venues' })).toBeVisible();
  await expect(bars.last()).not.toHaveAttribute('aria-label', label!);
  expect(await total.innerText()).toBe(before);
});

test('v2 Leaderboard: opens on 30 days, follows its period and rank, and Pro groups and filters', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (r) => {
    if (/\/api\/(leaderboard|markout-curves)/.test(r.url())) asked.push(new URL(r.url()).search);
  });
  await page.goto('/leaderboard?ui=v2');
  const title = page.getByRole('heading', { level: 1 });
  await expect(title).toHaveText(/ in 30 days\.$/);
  await page.getByRole('button', { name: '7 days', exact: true }).click();
  await expect(title).toHaveText(/ in 7 days\.$/);
  await page.getByRole('button', { name: 'Volume', exact: true }).click();
  await expect(title).toHaveText(/ traded the most, /);
  const last = page.locator('main button', { hasText: / trades/ }).last();
  await last.click();
  await expect(last).toHaveAttribute('aria-pressed', 'true');

  await page.getByRole('button', { name: 'Switch to Pro view' }).click();
  await expect(page.getByRole('button', { name: '7D', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('columnheader', { name: 'Volume' }).getByRole('button').click();
  await expect(page.getByRole('columnheader', { name: 'Volume' })).toHaveAttribute('aria-sort', 'descending');
  await page.getByRole('group', { name: 'Group the table by' }).getByRole('button', { name: 'Came via' }).click();
  await expect(page.getByRole('columnheader', { name: 'Came via' })).toBeVisible();
  await page.getByRole('button', { name: 'Reset' }).click();
  await expect(page.getByRole('columnheader', { name: 'Venue' })).toBeVisible();
  expect(new Set(asked.filter((q) => q !== '?days=1'))).toEqual(new Set(['?days=30', '?days=7']));
});

test('v2 Markouts: Standard explains a trade, and Pro filters, pauses and loads older ones', async ({ page }) => {
  await page.goto('/markouts?ui=v2');
  await expect(page.getByRole('heading', { level: 1, name: /^Traders came out .* the market\.$/ })).toBeVisible();
  await page.getByRole('button', { name: '1 min', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^A minute later, traders were .* the market\.$/ })).toBeVisible();
  await page.getByRole('button', { name: 'Worst', exact: true }).click();
  await expect(page.getByText(/^Someone (bought|sold) .+ for \$[\d,]+ on .+\.$/)).toBeVisible();

  await page.getByRole('button', { name: 'Switch to Pro view' }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const rows = page.locator('main tbody tr');
  await expect(rows).toHaveCount(12);
  const newest = await rows.first().innerText();
  await page.getByRole('button', { name: 'Sells', exact: true }).click();
  await expect(rows.first().getByRole('cell').nth(2)).toHaveText('Sell');
  expect(new Set(await rows.locator('td:nth-child(4)').allInnerTexts())).toEqual(new Set(['Sell']));
  await page.getByRole('button', { name: 'Reset' }).click();
  expect(await rows.first().innerText()).toBe(newest);
  await rows.nth(3).getByRole('button').click();
  await expect(rows.nth(3).getByRole('button')).toHaveAttribute('aria-pressed', 'true');

  const loaded = page.getByText(/^newest [\d,]+ loaded$/);
  const before = await loaded.innerText();
  const older = page.getByRole('button', { name: 'Older', exact: true });
  while (await older.isVisible()) await older.click();
  await page.getByRole('button', { name: 'Load older' }).click();
  await expect(loaded).not.toHaveText(before);
});
