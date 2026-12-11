import { stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { reply, escapeHtml, htmlPage } from './http-util.js';

/** Same-origin frontend serving (replaces express.static + the SPA fallback).
 *  Matches express.static defaults: weak ETag from size+mtime, Last-Modified,
 *  `Cache-Control: public, max-age=0`, dotfiles ignored, `/dir` → `/dir/`
 *  redirect, directory index. No Range support (the dashboard assets never
 *  need one; Accept-Ranges is therefore not advertised). */
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=UTF-8', '.css': 'text/css; charset=UTF-8', '.js': 'application/javascript; charset=UTF-8',
  '.mjs': 'application/javascript; charset=UTF-8', '.json': 'application/json; charset=UTF-8', '.map': 'application/json; charset=UTF-8',
  '.txt': 'text/plain; charset=UTF-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm',
  '.xml': 'application/xml', '.avif': 'image/avif', '.mp4': 'video/mp4', '.pdf': 'application/pdf',
};

async function serveFile(req: Request, path: string, info: { size: number; mtime: Date }): Promise<Response> {
  const headers = new Headers({
    'Cache-Control': 'public, max-age=0',
    'Last-Modified': info.mtime.toUTCString(),
    ETag: `W/"${info.size.toString(16)}-${info.mtime.getTime().toString(16)}"`,
    'Content-Type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
  });
  headers.set('Accept-Ranges', 'bytes');
  const file = Bun.file(path);
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') ?? '');
  if (range && (range[1] || range[2]) && req.method === 'GET') {
    const start = range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
    if (start >= info.size || start > end) { headers.set('Content-Range', `bytes */${info.size}`); return new Response(null, { status: 416, headers }); }
    headers.set('Content-Range', `bytes ${start}-${end}/${info.size}`);
    headers.set('Content-Length', String(end - start + 1));
    return new Response(file.slice(start, end + 1), { status: 206, headers });
  }
  return reply(req, 200, new Uint8Array(await file.arrayBuffer()), headers);
}

async function statFile(path: string) {
  try { return await stat(path); } catch { return undefined; }
}

function badRequest(req: Request): Promise<Response> {
  const headers = new Headers({ 'Content-Security-Policy': "default-src 'none'", 'X-Content-Type-Options': 'nosniff', 'Content-Type': 'text/html; charset=utf-8' });
  return reply(req, 400, htmlPage('Bad Request'), headers, false);
}

/** undefined ⇒ not a static hit (caller falls through to the SPA / 404). */
export async function serveStatic(req: Request, root: string, pathname: string, search: string): Promise<Response | undefined> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return undefined;
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { return badRequest(req); }
  if (rel.includes('\0') || rel.split('/').some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..')) return undefined;
  const full = normalize(join(root, rel));
  if (full !== root && !full.startsWith(root + sep)) return undefined;
  let info = await statFile(full);
  if (info?.isDirectory()) {
    if (!pathname.endsWith('/')) {
      const location = `${pathname}/${search}`;
      const headers = new Headers({ Location: location, 'Content-Type': 'text/html; charset=UTF-8', 'Content-Security-Policy': "default-src 'none'", 'X-Content-Type-Options': 'nosniff' });
      return reply(req, 301, htmlPage(`Redirecting to ${escapeHtml(location)}`, 'Redirecting'), headers, false);
    }
    const index = join(full, 'index.html');
    info = await statFile(index);
    return info?.isFile() ? serveFile(req, index, info) : undefined;
  }
  return info?.isFile() ? serveFile(req, full, info) : undefined;
}

export async function serveIndex(req: Request, root: string): Promise<Response | undefined> {
  const index = join(root, 'index.html');
  const info = await statFile(index);
  return info?.isFile() ? serveFile(req, index, info) : undefined;
}
