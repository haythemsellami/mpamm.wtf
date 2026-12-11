// Production build: bundles the SPA (index.html → hashed js/css/assets) and the
// shared worker (stable name, referenced from subscriptions.ts), then copies
// public/ to the dist root (robots.txt, sitemap.xml, og.png, tour/...).
// Bun does not bundle `new SharedWorker(new URL(...))`, hence the explicit entry.
import { cp, rm } from 'node:fs/promises';

const root = import.meta.dir;
const dist = `${root}/dist`;
await rm(dist, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: [`${root}/index.html`, `${root}/src/lib/stream.shared-worker.ts`],
  outdir: dist,
  target: 'browser',
  publicPath: '/',
  minify: true,
  splitting: true,
  naming: { entry: '[name].[ext]', chunk: 'assets/[name]-[hash].[ext]', asset: 'assets/[name]-[hash].[ext]' },
  define: { 'process.env.NODE_ENV': '"production"' },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
await cp(`${root}/public`, dist, { recursive: true });
for (const o of result.outputs) console.log(o.path.replace(`${root}/`, ''), `${(o.size / 1024).toFixed(1)} kB`);
