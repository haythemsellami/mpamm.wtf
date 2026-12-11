// Dev server: Bun's HTML bundler with HMR, plus what Vite's server.proxy did:
// /api → BACKEND (HTTP + SSE), /stream → BACKEND (WebSocket). public/ files are
// served at the root, the shared worker is bundled on request, and every other
// path falls back to the SPA shell (the `?view=chart` pop-out is a query on /).
import { readdirSync } from 'node:fs';
import index from './index.html';

import { backend, proxy, stream, websocket, type Data } from './proxy';

const port = Number(process.env.PORT ?? 5173);
const root = import.meta.dir;

const publicRoutes: Record<string, () => Response> = {};
for (const entry of readdirSync(`${root}/public`, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const rel = `${entry.parentPath.slice(`${root}/public`.length)}/${entry.name}`;
  publicRoutes[rel] = () => new Response(Bun.file(`${root}/public${rel}`));
}

const server = Bun.serve<Data>({
  port,
  development: { hmr: true, console: true },
  routes: {
    ...publicRoutes,
    '/api/*': proxy,
    '/stream': stream,
    '/stream.shared-worker.js': async () => {
      const built = await Bun.build({ entrypoints: [`${root}/src/lib/stream.shared-worker.ts`], target: 'browser' });
      return new Response(built.outputs[0], { headers: { 'content-type': 'text/javascript' } });
    },
    '/*': index,
  },
  websocket,
});
console.log(`web dev server on ${server.url} → ${backend.origin}`);
