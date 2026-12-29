import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import {
  QUOTE_STATS_REFRESH_MS,
  topicKey,
  type CompactQuoteHistory,
  type MarketsResponse,
  type QuoteStatsResponse,
  type StreamEnvelope,
  type StreamTopic,
} from '@mpamm/shared';

const health = async (page: Page) => (await (await page.request.get('/api/health')).json()).stream;
/** The second fake (playwright.config.ts): every frame at revision 1, as the service serves once a proposal was replaced. */
const REVISION_1_ORIGIN = 'http://127.0.0.1:8895';
/** Whether the chart of the last minute draws a venue `seconds` back. Read once the
 *  stream has drawn a few frames: before the first, the chart shows the history alone. */
const drawnBack = async (page: Page, seconds: number) => {
  const block = async () => Number(await page.locator('[data-quote-block]').getAttribute('data-quote-block'));
  await expect(page.locator('[data-quote-block]')).toHaveAttribute('data-quote-block', /^\d+$/);
  const from = await block();
  await expect.poll(block).toBeGreaterThan(from + 3);
  return page.locator('svg[data-quote]').evaluate((svg: SVGSVGElement, back) => {
    const { x, width } = svg.viewBox.baseVal,
      at = x + width - back * 1000;
    const runs = svg.querySelector('[data-venue="poe"]')!.getAttribute('d')!.split('M').slice(1);
    return runs.some((run) => Number.parseFloat(run) <= at && at <= Number(run.slice(run.lastIndexOf('H') + 1)));
  }, seconds);
};
/** Opens a tab from the header, or from a phone's bottom bar. */
const open = (page: Page, tab: string) =>
  page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: tab, exact: true }).click();

for (const [tab, topics] of [
  ['Markouts', 2],
  ['Volume', 3],
  ['Leaderboard', 1],
] as const) {
  test(`${tab} defers quote history until Execution is opened`, async ({ page }) => {
    const history: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/quotes/history') history.push(request.url());
    });
    const bootstrap = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/bootstrap' && response.ok());
    await page.goto(`/${tab.toLowerCase()}`);
    await bootstrap;
    await expect.poll(async () => (await health(page)).topics).toBe(topics);
    const initialRequests = history.length;
    expect(initialRequests).toBe(0);
    const quoteHistory = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/quotes/history' && response.ok());
    await open(page, 'Execution');
    await quoteHistory;
    await expect(page.getByRole('heading', { name: /^Spread range/ })).toBeVisible();
    await expect.poll(async () => (await health(page)).topics).toBe(3);
    const executionRequests = history.length;
    expect(executionRequests).toBeGreaterThan(0);
    const back = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/bootstrap' && response.ok());
    await open(page, tab);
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
  await expect(page.getByRole('heading', { name: /^Spread range/ })).toBeVisible();
  await expect.poll(async () => (await health(page)).topics).toBe(3);
  const other = await context.newPage();
  await other.goto('/');
  await expect(other.getByRole('heading', { name: 'What each size costs' })).toBeVisible();
  await expect.poll(async () => (await health(page)).connections).toBe(1);
  await other.getByLabel('Asset').selectOption('BTC');
  await expect.poll(async () => (await health(page)).topics).toBe(5);
  await other.getByRole('button', { name: 'Switch to Pro view' }).click();
  await expect(other.getByRole('heading', { level: 1, name: 'BTC/USDC' })).toBeVisible();
  await other.getByRole('button', { name: '$100k', exact: true }).click();
  await expect(other.getByRole('button', { name: '$100k', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await other.close();
  await expect.poll(async () => (await health(page)).topics).toBe(3);
  const paths = new Set<string>();
  page.on('request', (request) => paths.add(new URL(request.url()).pathname));
  await open(page, 'Volume');
  await expect.poll(async () => (await health(page)).topics).toBe(3);
  await expect.poll(() => paths.has('/api/gas')).toBe(true);
  await open(page, 'Markouts');
  await page.getByRole('button', { name: 'Switch to Pro view' }).click();
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  await expect(pause).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect.poll(async () => (await health(page)).connections).toBe(0);
  const restoredFills = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/fills' && response.ok());
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await restoredFills;
  await expect.poll(async () => (await health(page)).connections).toBe(1);
  await pause.click();
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
  await open(page, 'Leaderboard');
  await expect.poll(async () => (await health(page)).topics).toBe(1);
  await expect.poll(() => paths.has('/api/leaderboard')).toBe(true);
  const otherWindow = page.waitForResponse(
    async (response) => new URL(response.url()).pathname === '/api/leaderboard' && response.ok() && (await response.json()).days === 7,
  );
  await page.getByRole('button', { name: '7D', exact: true }).click();
  await otherWindow;
  await open(page, 'Execution');
  // Pro's market list adds its spreads.
  await expect.poll(async () => (await health(page)).topics).toBe(4);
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
  await page.getByLabel('Market').selectOption('ETH/USDC');
  await expect(page.getByLabel('Market')).toHaveValue('ETH/USDC');
  await expect(page.getByRole('heading', { name: 'You receive' })).toBeVisible();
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
  await open(page, 'Execution');
  const replay = await (await replayResponse).json();
  const stats = await (await statsResponse).json();
  const duringAbsence = replay.frames.filter((q: { block: number }) => q.block > firstBlock && q.block <= firstBlock + 8);
  expect(duringAbsence.map((q: { block: number }) => q.block)).toEqual(Array.from({ length: 8 }, (_, i) => firstBlock + i + 1));
  expect(stats.windowMs).toBe(300_000);
  const reference = stats.rows.find((row: { venueId: string }) => row.venueId === 'binance');
  expect(reference.n).toBeGreaterThanOrEqual(8);
  await expect
    .poll(async () => Number(await page.locator('[data-stats-venue="binance"]').getAttribute('data-stats-n')))
    .toBeGreaterThanOrEqual(reference.n);
  await expect(page.locator('svg[data-quote]')).toBeVisible();
  await page.getByRole('button', { name: 'Switch to Pro view' }).click();
  // The lag rides the same statistics: a venue's estimate, and a dash without one.
  const lagMs = (venueId: string) => stats.rows.find((row: { venueId: string }) => row.venueId === venueId)?.lagMs;
  expect([lagMs('poe'), lagMs('clober-vault'), lagMs('metric'), lagMs('binance')]).toEqual([400, 1300, undefined, undefined]);
  const lag = (venueId: string) => page.locator(`[data-stats-venue="${venueId}"] [data-lag]`);
  await expect(lag('poe')).toHaveText('400');
  await expect(lag('clober-vault')).toHaveText('1300');
  await expect(lag('metric')).toHaveText('—');
  await expect(lag('binance')).toHaveText('—');

  // A new browser context has no local samples or shared worker. It must see
  // the existing server window immediately, rather than start its own count.
  const freshContext = await context.browser()!.newContext();
  try {
    const newcomer = await freshContext.newPage();
    await newcomer.goto(new URL('/', page.url()).href);
    await expect
      .poll(async () => Number(await newcomer.locator('[data-stats-venue="binance"]').getAttribute('data-stats-n')))
      .toBeGreaterThanOrEqual(reference.n);
  } finally {
    await freshContext.close();
  }
  await page.screenshot({ path: test.info().outputPath('shared-execution-history.png'), fullPage: true });
});

test('a stock token says how its exchange price is converted', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Asset').selectOption('SPYx');
  await expect(
    page.getByText(/^Kraken includes its [\d.]+ bps taker fee and is converted from USD with the live USDC\/USD mid\./),
  ).toBeVisible();
});

test('the pickers offer only what a propAMM quotes, and keep it over the tabs', async ({ page }) => {
  // Each market keeps its pool in the state; past `left`, only a baseline still quotes it.
  let left: string[] = [];
  await page.route(/\/api\/markets\?size=1000/, async (route) => {
    const body = await (await route.fetch()).json();
    body.quotes.rows = body.quotes.rows.filter(
      (r: { market: string; venueId: string }) => left.includes(r.market) || r.venueId === 'kuru-v2',
    );
    await route.fulfill({ json: body });
  });
  const assets = page.getByLabel('Asset').locator('option');
  await page.goto('/');
  await expect(assets).toHaveText(['MON']); // nobody quotes: the pair on screen alone
  left = ['MON/USDC', 'BTC/USDC', 'ETH/USDC'];
  await page.reload();
  await expect(assets).toHaveText(['MON', 'BTC', 'ETH']);
  left = ['MON/USDC', 'ETH/USDC', 'XAUt/USDC'];
  await page.getByRole('link', { name: 'Volume' }).click();
  await page.getByRole('link', { name: 'Execution' }).click();
  await expect(assets).toHaveText(['MON', 'BTC', 'ETH', 'XAUt']);
});

test("Pro's market list follows the stream, and the pickers with it", async ({ page }) => {
  // Without a board from REST, only the stream can fill the list.
  await page.route(/\/api\/markets\?size=1000/, (route) => route.abort());
  await page.goto('/');
  await page.getByRole('button', { name: 'Switch to Pro view' }).click();
  const list = page.getByRole('complementary', { name: 'Markets' });
  const eth = list.getByRole('button', { name: /^ETH\/USDC/ });
  await expect(eth).toHaveText(/\d$/);
  const first = await eth.textContent();
  await expect(eth).not.toHaveText(first!);
  // Registered, but quoted by nobody.
  await expect(list.getByRole('button', { name: /^EWYx\/USDC/ })).toHaveCount(0);
});

test('Execution: Standard answers for a side and a size, and Pro switches market and venue', async ({ page }) => {
  await page.goto('/');
  const answer = page.getByRole('heading', { level: 1 });
  await expect(answer).toHaveText(/ gives you [\d,]+ MON\.$/);
  await expect(page.getByText('best price')).toHaveCount(1);
  await page.getByRole('button', { name: 'Sell', exact: true }).click();
  await expect(answer).toHaveText(/ gives you (9\d\d|1,0\d\d)\.\d\d USDC\.$/);
  await page.getByRole('slider', { name: 'Trade size' }).fill('12');
  await expect(answer).toHaveText(/ gives you (9,\d\d\d|10,\d\d\d)\.\d\d USDC\.$/);
  await expect(page.getByRole('heading', { name: 'Sell price, last 60 seconds at $10k' })).toBeVisible();

  await page.getByRole('button', { name: 'Switch to Pro view' }).click();
  await expect(page.getByRole('button', { name: '$10k', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const bids = page.locator('[data-side="bid"]');
  const venue = await bids.last().getAttribute('data-venue');
  await bids.last().click();
  await expect(page.locator(`[data-side="ask"][data-venue="${venue}"]`)).toHaveAttribute('aria-pressed', 'true');
  await page.getByLabel('Find a market').fill('eth usdc');
  await page.getByRole('button', { name: /^ETH\/USDC/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'ETH/USDC' })).toBeVisible();
  await expect(bids.first()).toBeVisible();
});

test('a venue that misses a block stays greyed, and the timing overlay reports each hop', async ({ page }) => {
  test.setTimeout(30_000);
  await page.goto('/?timing=1');
  await expect(page.locator('[data-quote-block]')).toBeVisible();
  // The fake skips one venue every sixth block.
  await page.getByRole('button', { name: 'Switch to Pro view' }).click();
  const late = page.locator('[data-late]').first();
  await expect(late).toBeVisible({ timeout: 15_000 });
  const overlay = page.locator('[data-timing-overlay]');
  await expect(overlay).toBeVisible();
  await expect(overlay.locator('[data-hop="receive → paint"]')).not.toContainText('—', { timeout: 15_000 });
  await expect(overlay.locator('[data-hop="proposal → paint"]')).not.toContainText('—');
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
  const n = summary.rows.find((row) => row.venueId === 'binance')!.n;
  await expect
    .poll(async () => Number(await page.locator('[data-stats-venue="binance"]').getAttribute('data-stats-n')))
    .toBeGreaterThanOrEqual(n);
  // 20 s back is before the page opened: drawn from the history alone.
  expect(await drawnBack(page, 20)).toBe(true);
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
  expect(await drawnBack(bare, 20)).toBe(false);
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
  // Two seconds back is amid them: a gap there if they were missed.
  expect(await drawnBack(page, 2)).toBe(true);
  expect(requests).toHaveLength(2);
});

test('Execution answers from the board until its first curves, for the market it opened on alone', async ({ context, page }) => {
  await context.addInitScript(() => Object.defineProperty(window, 'SharedWorker', { value: undefined }));
  // A socket that opens and says nothing.
  await page.routeWebSocket('**/stream', () => {});
  await page.goto('/');
  const answer = page.getByRole('heading', { level: 1 });
  await expect(answer).toHaveText(/ gives you [\d,]+ MON\.$/);
  await expect(page.getByText('best price')).toHaveCount(1);
  await expect(page.getByRole('slider', { name: 'Trade size' })).toHaveCount(0);
  await page.getByLabel('Asset').selectOption('BTC');
  await expect(answer).toHaveText('Getting live prices…');
  await page.getByLabel('Asset').selectOption('MON');
  await expect(answer).toHaveText('Getting live prices…');
});

test('the view and theme survive the tabs and a reload, and each tab opens at its top', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/volume');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'Volume' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByText(/^Live at block [\d,]+$/)).toBeVisible();
  await page.getByRole('button', { name: 'Switch to Pro view' }).click();
  await page.getByRole('button', { name: 'Switch to Dark theme' }).click();
  await nav.getByRole('link', { name: 'Execution' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('[data-quote-block]')).toHaveAttribute('data-quote-block', /^\d+$/);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Switch to Standard view' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Switch to Light theme' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(nav).toBeInViewport();
  await page.evaluate(() => window.scrollTo(0, 600));
  await nav.getByRole('link', { name: 'Markouts' }).click();
  await expect(page).toHaveURL(/\/markouts$/);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await page.keyboard.press('Tab');
  await expect(page.locator('main :focus')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  expect(errors).toEqual([]);
});

test('Volume: a bar narrows the breakdown to its day, and Pro hides a venue from the charts alone', async ({ page }) => {
  await page.goto('/volume');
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

test('Leaderboard: opens on 30 days, follows its period and rank, and Pro groups and filters', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (r) => {
    if (/\/api\/(leaderboard|markout-curves)/.test(r.url())) asked.push(new URL(r.url()).search);
  });
  await page.goto('/leaderboard');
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
  await expect(page.getByRole('button', { name: '5s', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('columnheader', { name: 'Volume' }).getByRole('button').click();
  await expect(page.getByRole('columnheader', { name: 'Volume' })).toHaveAttribute('aria-sort', 'descending');
  await page.getByRole('group', { name: 'Group the table by' }).getByRole('button', { name: 'Came via' }).click();
  await expect(page.getByRole('columnheader', { name: 'Came via' })).toBeVisible();
  await page.getByRole('button', { name: 'Reset' }).click();
  await expect(page.getByRole('columnheader', { name: 'Venue' })).toBeVisible();
  expect(new Set(asked.filter((q) => q !== '?days=1'))).toEqual(new Set(['?days=30', '?days=7']));
});

test('Markouts: Latest lists the newest trade even without a result', async ({ page }) => {
  await page.route(/\/api\/fills\?/, async (route) => {
    const fills = await (await route.fetch()).json();
    // Dated ahead, so that no live trade pushes it off the list, under an id no live copy replaces.
    fills.unshift({
      ...fills[0],
      id: 'poe-0xfixture-1',
      usd: 4321,
      ts: Date.now() + 3_600_000,
      markoutsBps: [null, null, null, null, null],
    });
    await route.fulfill({ json: fills });
  });
  await page.goto('/markouts');
  const row = page.getByRole('button', { name: /\$4,321 trade$/ });
  await expect(row).toHaveText(/—not yet\$4,321 trade$/);
  // A trade with a result opens first.
  await expect(row).toHaveAttribute('aria-pressed', 'false');
  await row.click();
  await expect(page.getByText(/^Someone (bought|sold) .+ for \$4,321 on .+\.$/)).toBeVisible();
  const explained = page.locator('div', { has: page.getByRole('heading', { name: 'What that means' }) }).last();
  await expect(explained.getByText('not yet', { exact: true })).toHaveCount(5);
});

test('Markouts: Standard explains a trade, and Pro filters, pauses and loads older ones', async ({ page }) => {
  await page.goto('/markouts');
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
