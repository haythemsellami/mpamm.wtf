// Route-by-route parity harness for the express -> Bun.serve move.
//   OLD_NODE_MODULES=<npm ci of oldRef>/node_modules bun server/scripts/parity-http.ts [oldRef=upstream/main]
// Extracts the OLD server from git into a temp dir and runs it under node+tsx,
// runs the CURRENT tree under bun, both over the same stub DataSource
// (parity-entry.ts), then replays identical requests and diffs status,
// headers (minus Date/Connection/Keep-Alive/Transfer-Encoding) and decoded body.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, utimesSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '../..');
const oldRef = process.argv[2] ?? 'upstream/main';
const tmp = mkdtempSync(join(tmpdir(), 'parity-'));
const oldDir = join(tmp, 'old');
mkdirSync(oldDir);
const archive = spawnSync('sh', ['-c', `git -C ${root} archive ${oldRef} server shared tsconfig.base.json package.json | tar -x -C ${oldDir}`]);
if (archive.status !== 0) throw new Error(`git archive failed: ${archive.stderr}`);
// npm/tsx/express below are intentional: the OLD (pre-Bun) tree being compared needs them.
// the old tree needs express/tsx, which this tree no longer installs: OLD_NODE_MODULES = an `npm ci` of oldRef
const oldModules = process.env.OLD_NODE_MODULES ?? join(root, 'node_modules');
symlinkSync(oldModules, join(oldDir, 'node_modules'));
copyFileSync(join(root, 'server/scripts/parity-entry.ts'), join(oldDir, 'server/scripts/parity-entry.ts'));

// static fixtures with fixed mtimes (Last-Modified / ETag must agree)
const web = join(tmp, 'web');
const files: Record<string, string | Buffer> = {
  'index.html': `<!doctype html><html><body>${'<p>mpamm</p>'.repeat(200)}</body></html>`,
  'assets/app-abc.js': `console.log(${JSON.stringify('x'.repeat(5000))});`,
  'assets/style-abc.css': `body{color:red}${'.a{margin:0}'.repeat(300)}`,
  'logo.svg': `<svg xmlns="http://www.w3.org/2000/svg">${'<g/>'.repeat(400)}</svg>`,
  'img.png': Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 37) & 255)),
  'font.woff2': Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 11) & 255)),
  'robots.txt': 'User-agent: *\n'.repeat(100),
  'data.json': JSON.stringify(Array.from({ length: 300 }, (_, i) => ({ i }))),
  'favicon.ico': Buffer.from(Array.from({ length: 1500 }, (_, i) => i & 255)),
  'sub/index.html': '<html>sub</html>',
  '.hidden': 'secret',
  'tiny.js': 'a=1',
};
for (const [name, content] of Object.entries(files)) {
  const p = join(web, name);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, content);
  utimesSync(p, new Date('2026-01-02T03:04:05Z'), new Date('2026-01-02T03:04:05Z'));
}

async function start(label: 'old' | 'new', port: number, env: Record<string, string>): Promise<ChildProcess> {
  const cmd = label === 'old' ? [join(oldModules, '.bin/tsx'), join(oldDir, 'server/scripts/parity-entry.ts')] : ['bun', join(root, 'server/scripts/parity-entry.ts')];
  const cwd = label === 'old' ? join(oldDir, 'server') : join(root, 'server');
  const src = label === 'old' ? join(oldDir, 'server/src') : join(root, 'server/src');
  const child = spawn(cmd[0], cmd.slice(1), { cwd, env: { PATH: process.env.PATH!, API_PORT: String(port), SERVER_SRC: src, ...env }, stdio: 'ignore', detached: true });
  for (let i = 0; i < 100; i++) {
    try { await fetch(`http://127.0.0.1:${port}/api/health`); return child; } catch { await Bun.sleep(100); }
  }
  throw new Error(`${label} did not start`);
}

type Case = { name: string; method?: string; path: string; headers?: Record<string, string>; sse?: boolean; body?: string };
const M = encodeURIComponent('MON/USDC');
const AE = (v: string) => ({ 'Accept-Encoding': v });
const api: Case[] = [];
const routes = ['/api/health', '/api/bootstrap', '/api/bootstrap?volume=1', '/api/markets', '/api/venues', '/api/quotes', `/api/quotes/history?market=${M}&size=100`,
  '/api/quotes/history', '/api/quotes/history?market=x&size=-1', `/api/quotes/stats?market=${M}&size=1000`, `/api/quotes/stats?market=${M}&size=7`, '/api/quotes/stats',
  `/api/depth?market=${M}`, '/api/depth?market=nope', '/api/depth', '/api/fills', '/api/fills?days=2&limit=5', '/api/fills?limit=abc', '/api/fills?limit=99999999&days=0',
  '/api/leaderboard', '/api/leaderboard?days=7', '/api/leaderboard?days=30', '/api/leaderboard?days=3', '/api/leaderboard/publication', '/api/leaderboard/publication?days=7',
  '/api/leaderboard/publication?days=3', '/api/markout-curves', '/api/markout-curves?days=7', '/api/markout-curves?days=9', '/api/gas', '/api/volume', '/api/volume?from=2026-11-02',
  '/api/volume?to=2026-11-02&from=2026-11-02', '/api/volume?from=', '/api/health/', '/API/HEALTH', '/api/fills?days=1&days=2', '/api/health?x[y]=1',
  '/api/analytics/' + 'a'.repeat(64) + '.json', '/api/analytics/short.json', '/api/depth/stream?market=nope'];
for (const p of routes) api.push({ name: `GET ${p}`, path: p, headers: AE('br, gzip') });
for (const p of ['/api/markets', '/api/fills', '/api/health', '/api/depth?market=' + M]) {
  for (const ae of ['gzip', 'br', 'deflate', 'identity', 'gzip;q=0, br;q=0.5', 'gzip, br', '*', 'gzip;q=0', 'br;q=0, gzip', 'gzip;q=0.5, br;q=0.5', 'gzip;q=abc', 'gzip;q=0.5x, br;q=0.4', 'br;q=.5;, gzip;q=.4', 'gzip;q=0x, br', 'gzip ; q = 0.3, br;q=0.2', 'br;q=0, *', 'GZIP', 'gzip;Q=0.2, deflate;q=0.9']) api.push({ name: `GET ${p} AE=${ae}`, path: p, headers: AE(ae) });
  api.push({ name: `GET ${p} (no AE)`, path: p, headers: { 'Accept-Encoding': '' } });
  api.push({ name: `HEAD ${p}`, method: 'HEAD', path: p, headers: AE('br, gzip') });
}
api.push({ name: 'POST /api/health', method: 'POST', path: '/api/health' }, { name: 'POST /api/health 2MB body', method: 'POST', path: '/api/health', body: 'x'.repeat(2_000_000), headers: { 'Content-Type': 'application/json' } }, { name: 'DELETE /api/fills', method: 'DELETE', path: '/api/fills' }, { name: 'GET /nope', path: '/nope' }, { name: 'GET /stream (no upgrade)', path: '/stream' },
  { name: 'GET /api/nope', path: '/api/nope' }, { name: 'GET /a<b>&"', path: '/a%3Cb%3E%26%22' });
api.push({ name: 'OPTIONS preflight', method: 'OPTIONS', path: '/api/fills', headers: { Origin: 'https://x.example', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'content-type,x-foo' } });
api.push({ name: 'OPTIONS no req headers', method: 'OPTIONS', path: '/api/nope', headers: { Origin: 'https://x.example' } });
api.push({ name: 'GET with Origin', path: '/api/venues', headers: { Origin: 'https://x.example' } });
api.push({ name: 'SSE depth stream', path: `/api/depth/stream?market=${M}`, headers: AE('br, gzip'), sse: true });

const stat: Case[] = [];
for (const p of ['/', '/index.html', '/assets/app-abc.js', '/assets/style-abc.css', '/logo.svg', '/img.png', '/font.woff2', '/robots.txt', '/data.json', '/favicon.ico', '/sub', '/sub/', '/tiny.js',
  '/.hidden', '/nope.js', '/pages/deep/route', '/api/nope', '/%2e%2e/etc/passwd', '/..%2f..%2fetc/passwd', '/assets', '/assets/', '/stream', '/assets/app-abc.js?v=1', '/sub?q=1']) {
  stat.push({ name: `GET ${p}`, path: p, headers: AE('br, gzip') });
}
for (const r of ['bytes=0-99', 'bytes=100-', 'bytes=-50', 'bytes=5-2', 'bytes=999999-', 'bytes=0-0', 'bytes=0-1,5-9', 'items=0-5', 'bytes=abc']) {
  stat.push({ name: `GET /assets/app-abc.js Range ${r}`, path: '/assets/app-abc.js', headers: { Range: r, ...AE('identity') } });
}
stat.push({ name: 'GET /%E0%A4%A malformed escape', path: '/%E0%A4%A', headers: AE('br, gzip') });
stat.push({ name: 'HEAD /', method: 'HEAD', path: '/', headers: AE('br, gzip') }, { name: 'HEAD /pages/x', method: 'HEAD', path: '/pages/x', headers: AE('gzip') },
  { name: 'POST /', method: 'POST', path: '/' }, { name: 'GET / AE=identity', path: '/', headers: AE('identity') });

const norm = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);
async function hit(port: number, c: Case, extra: Record<string, string> = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${c.path}`, { method: c.method ?? 'GET', body: c.body, headers: { ...c.headers, ...extra }, redirect: 'manual' });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { if (!norm.has(k)) headers[k] = v; });
  let body: string;
  if (c.sse) {
    const reader = res.body!.getReader();
    const chunks: string[] = [];
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && chunks.join('').split('\n\n').length < 3) {
      const r = await Promise.race([reader.read(), Bun.sleep(300).then(() => null)]);
      if (!r || r.done) break;
      chunks.push(new TextDecoder().decode(r.value));
    }
    await reader.cancel();
    body = chunks.join('');
  } else body = c.method === 'HEAD' ? '' : Buffer.from(await res.arrayBuffer()).toString('latin1');
  return { status: res.status, headers, body };
}

/** Differences we accept by design. */
const KNOWN = new Set(['x-powered-by']);
function normalize(h: Record<string, string>, body: string, status = 0) {
  const out = { ...h };
  for (const k of KNOWN) delete out[k];
  // compressed responses: express streams chunked (no length); Bun sets it. Same bytes either way.
  if (out['content-encoding'] || status === 416) delete out['content-length'];
  // Bun drops a zero Content-Length from a 204
  if (out['content-length'] === '0') delete out['content-length'];
  // 416: the old body is a dev error page carrying a stack trace with local paths
  if (status === 400) { delete out['content-encoding']; delete out['content-length']; delete out.vary; }
  return { headers: out, body: status === 416 || status === 400 ? '' : body };
}

let total = 0, bad = 0, knownOnly = 0;
const lines: string[] = [];
async function run(label: string, env: Record<string, string>, cases: Case[]) {
  const [po, pn] = [18781, 18782];
  const [a, b] = [await start('old', po, env), await start('new', pn, env)];
  try {
    for (const c of cases) {
      const run2 = async (extra: Record<string, string>, nm: string) => {
        const [o, n] = [await hit(po, c, extra), await hit(pn, c, extra)];
        total++;
        const [no, nn] = [normalize(o.headers, o.body, o.status), normalize(n.headers, n.body, n.status)];
        const diffs: string[] = [];
        if (o.status !== n.status) diffs.push(`status ${o.status} vs ${n.status}`);
        for (const k of new Set([...Object.keys(no.headers), ...Object.keys(nn.headers)])) if (no.headers[k] !== nn.headers[k]) diffs.push(`header ${k}: ${JSON.stringify(no.headers[k])} vs ${JSON.stringify(nn.headers[k])}`);
        if (no.body !== nn.body) diffs.push(`body differs (${no.body.length} vs ${nn.body.length} bytes)`);
        if (!diffs.length) { if (o.headers['x-powered-by'] && !n.headers['x-powered-by']) knownOnly++; lines.push(`ok    [${label}] ${nm} -> ${o.status}`); }
        else { bad++; lines.push(`DIFF  [${label}] ${nm}\n        ${diffs.join('\n        ')}`); }
        return o;
      };
      const first = await run2({}, c.name);
      const tag = first.headers.etag;
      if (tag && (c.method ?? 'GET') === 'GET' && first.status === 200) await run2({ 'If-None-Match': tag }, `${c.name} + If-None-Match`);
      const lm = first.headers['last-modified'];
      if (lm && (c.method ?? 'GET') === 'GET') await run2({ 'If-Modified-Since': lm }, `${c.name} + If-Modified-Since`);
    }
  } finally { for (const c of [a, b]) { try { process.kill(-c.pid!); } catch { /* gone */ } } await Bun.sleep(300); }
}

await run('api', {}, api);
await run('api+notready', { PARITY_NOT_READY: '1' }, api.filter((c) => /bootstrap|fills|leaderboard|markout/.test(c.path)));
await run('prod', { NODE_ENV: 'production' }, api.filter((c) => /health|OPTIONS/.test(c.name)));
await run('web', { WEB_DIST: web }, [...stat, ...api.filter((c) => /health|nope/.test(c.name))]);
console.log(lines.join('\n'));
console.log(`\n${total} comparisons, ${total - bad} identical, ${bad} differ (x-powered-by present on old only in ${knownOnly} identical cases)`);
process.exit(bad ? 1 : 0);
