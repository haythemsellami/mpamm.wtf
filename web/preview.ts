// Serves the production build (dist/) the way the single-service image does:
// static files, SPA fallback to index.html, /api and /stream proxied to BACKEND.
import { backend, proxy, stream, websocket, type Data } from './proxy';

const dist = `${import.meta.dir}/dist`;
const server = Bun.serve<Data>({
  port: Number(process.env.PORT ?? 4173),
  routes: { '/api/*': proxy, '/stream': stream },
  async fetch(req) {
    const { pathname } = new URL(req.url);
    const file = Bun.file(`${dist}${pathname}`);
    if (pathname !== '/' && !pathname.includes('..') && (await file.exists())) return new Response(file);
    return new Response(Bun.file(`${dist}/index.html`));
  },
  websocket,
});
console.log(`preview of dist/ on ${server.url} → ${backend.origin}`);
