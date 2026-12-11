// Backend proxy shared by dev.ts and preview.ts (what Vite's server.proxy did):
// /api → BACKEND (HTTP + SSE), /stream → BACKEND (WebSocket, subprotocol passed through).
export const backend = new URL(process.env.BACKEND_URL ?? 'http://localhost:8787');

export async function proxy(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const target = new URL(url.pathname + url.search, backend);
  const headers = new Headers(req.headers);
  headers.set('host', backend.host);
  return fetch(target, { method: req.method, headers, body: req.body, redirect: 'manual', decompress: false } as RequestInit);
}

export type Data = { upstream: WebSocket };

/** Connect upstream first so the subprotocol the backend picks is the one the browser is told. */
export async function stream(req: Request, srv: Bun.Server<Data>): Promise<Response | undefined> {
  const url = new URL(backend);
  url.protocol = backend.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/stream';
  const offered = req.headers.get('sec-websocket-protocol')?.split(',').map((p) => p.trim()).filter(Boolean) ?? [];
  const upstream = offered.length ? new WebSocket(url, offered) : new WebSocket(url);
  upstream.binaryType = 'arraybuffer';
  const opened = await new Promise<boolean>((resolve) => {
    upstream.onopen = () => resolve(true);
    upstream.onerror = upstream.onclose = () => resolve(false);
  });
  if (!opened) return new Response('backend unavailable', { status: 502 });
  const headers = upstream.protocol ? { 'Sec-WebSocket-Protocol': upstream.protocol } : undefined;
  if (srv.upgrade(req, { data: { upstream }, headers })) return undefined;
  upstream.close();
  return new Response('upgrade failed', { status: 400 });
}

export const websocket: Bun.WebSocketHandler<Data> = {
  open(ws) {
    const { upstream } = ws.data;
    upstream.onmessage = (e) => ws.send(e.data as string | ArrayBuffer);
    upstream.onclose = upstream.onerror = () => ws.close();
  },
  message(ws, message) { ws.data.upstream.send(message); },
  close(ws) { ws.data.upstream.close(); },
};
