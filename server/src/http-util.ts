import { brotliCompress, gzip, deflate, constants } from 'node:zlib';
import { promisify } from 'node:util';

/** Hand-written HTTP plumbing that replaces express + cors + compression. It
 *  reproduces their observable behaviour (headers, status codes, 304s,
 *  negotiation) route for route; see scripts/parity-http.ts. */

const zbr = promisify(brotliCompress);
const zgz = promisify(gzip);
const zdf = promisify(deflate);

/** Responses under this size are sent as-is (the `compression` default). */
export const COMPRESS_THRESHOLD = 1024;
type Encoding = 'br' | 'gzip' | 'deflate';
const ENCODINGS: Encoding[] = ['br', 'gzip', 'deflate'];

/** Highest-q encoding the client accepts; ties go to the server's order
 *  (br, gzip, deflate). `identity`-only or absent header ⇒ undefined. */
export function negotiate(accept: string | null, offered: readonly Encoding[] = ENCODINGS): Encoding | undefined {
  if (!accept) return undefined;
  const q = new Map<string, number>();
  for (const part of accept.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    const m = params.map((x) => /^q\s*=\s*(\S+)$/.exec(x.trim())).find(Boolean); // case-sensitive `q`, like negotiator: `Q=` is ignored
    const v = m ? parseFloat(m[1]) : 1; // parseFloat like negotiator: `q=0.5x` is 0.5
    q.set(name, Number.isFinite(v) ? v : 0);
  }
  let best: Encoding | undefined; let bestQ = 0;
  for (const e of offered) {
    const v = q.get(e) ?? q.get('*') ?? 0;
    if (v > bestQ) { best = e; bestQ = v; }
  }
  return best;
}

/** mime-db's "compressible" set, reduced to what this service ships. */
export function isCompressible(contentType: string | null): boolean {
  if (!contentType) return false;
  return /^(text\/|application\/(json|javascript|x-javascript|xml|manifest\+json|wasm)|[^;]*\+(json|xml)|image\/(svg\+xml|x-icon|vnd\.microsoft\.icon|bmp)|font\/(ttf|otf)|application\/x-font-ttf)/i.test(contentType.trim());
}

/** express's default ETag: weak, `<hex length>-<sha1 base64[0..27]>`. */
export function etagOf(body: Uint8Array): string {
  const hash = new Bun.CryptoHasher('sha1').update(body).digest('base64').slice(0, 27);
  return `W/"${body.byteLength.toString(16)}-${hash}"`;
}

const stripWeak = (t: string) => t.trim().replace(/^W\//, '');
/** RFC 7232 If-None-Match / If-Modified-Since freshness (the `fresh` module). */
export function isFresh(req: Request, etag: string | null, lastModified: string | null): boolean {
  const inm = req.headers.get('if-none-match');
  const ims = req.headers.get('if-modified-since');
  if (!inm && !ims) return false;
  if ((req.headers.get('cache-control') ?? '').includes('no-cache')) return false;
  if (inm && inm.trim() !== '*') {
    if (!etag) return false;
    const mine = stripWeak(etag);
    if (!inm.split(',').some((t) => stripWeak(t) === mine)) return false;
  } else if (inm === null && !ims) return false;
  if (ims && !inm && lastModified) {
    const since = Date.parse(ims); const modified = Date.parse(lastModified);
    if (Number.isNaN(since) || Number.isNaN(modified) || modified > since) return false;
  } else if (ims && !inm && !lastModified) return false;
  return true;
}

const enc = new TextEncoder();
export const toBytes = (b: string | Uint8Array): Uint8Array => (typeof b === 'string' ? enc.encode(b) : b);

/** The response pipeline every non-streaming reply goes through: ETag, 304
 *  freshness, then compression (HEAD, 204/304, no-transform, an already-set
 *  Content-Encoding and incompressible types are left alone). */
export async function reply(req: Request, status: number, body: string | Uint8Array | null, headers: Headers, withEtag = true): Promise<Response> {
  const head = req.method === 'HEAD';
  const bytes = body === null ? null : toBytes(body);
  if (bytes && withEtag && !headers.has('ETag')) headers.set('ETag', etagOf(bytes));
  if (status === 200 && (req.method === 'GET' || head) && isFresh(req, headers.get('ETag'), headers.get('Last-Modified'))) {
    for (const h of ['Content-Type', 'Content-Length', 'Transfer-Encoding']) headers.delete(h);
    return new Response(null, { status: 304, headers });
  }
  if (!bytes) return new Response(null, { status, headers });
  const type = headers.get('Content-Type');
  const encoding = !head && status !== 204 && status !== 304 && !headers.has('Content-Encoding')
    && !(headers.get('Cache-Control') ?? '').toLowerCase().includes('no-transform')
    && bytes.byteLength >= COMPRESS_THRESHOLD && isCompressible(type)
    ? negotiate(req.headers.get('accept-encoding')) : undefined;
  const vary = headers.get('Vary');
  if (!isCompressible(type)) { /* compression's filter rejects it: no Vary either */ }
  else if (!vary) headers.set('Vary', 'Accept-Encoding');
  else if (!/accept-encoding|\*/i.test(vary)) headers.set('Vary', `${vary}, Accept-Encoding`);
  if (!encoding) {
    headers.set('Content-Length', String(bytes.byteLength));
    return new Response(head ? null : bytes, { status, headers });
  }
  const out = encoding === 'br' ? await zbr(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
    : encoding === 'gzip' ? await zgz(bytes) : await zdf(bytes);
  const etag = headers.get('ETag');
  if (etag && !etag.startsWith('W/')) headers.set('ETag', `W/${etag}`);
  headers.set('Content-Encoding', encoding);
  headers.set('Content-Length', String(out.byteLength));
  return new Response(out, { status, headers });
}

/** `cors()` defaults: any origin; preflights answered 204 for every path. */
export function corsHeaders(req: Request, headers: Headers): void {
  headers.set('Access-Control-Allow-Origin', '*');
  if (req.method !== 'OPTIONS') return;
  headers.set('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE');
  const requested = req.headers.get('access-control-request-headers');
  if (requested) headers.set('Access-Control-Allow-Headers', requested);
  headers.append('Vary', 'Access-Control-Request-Headers');
  headers.set('Content-Length', '0');
}

export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The minimal error page finalhandler / send emit. */
export const htmlPage = (message: string, title = 'Error'): string =>
  `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>${title}</title>\n</head>\n<body>\n<pre>${message}</pre>\n</body>\n</html>\n`;

/** finalhandler's 404 for an unmatched route. */
export function notFound(req: Request, pathname: string): [number, string, Headers] {
  const headers = new Headers({
    'Content-Security-Policy': "default-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': 'text/html; charset=utf-8',
  });
  return [404, htmlPage(`Cannot ${escapeHtml(req.method)} ${escapeHtml(pathname)}`), headers];
}
