// viem webSocket() transport round trip against a local Bun.serve JSON-RPC stub: request, newHeads subscribe/unsubscribe, server-side close + reconnect, client close. `bun server/scripts/viem-ws-roundtrip.ts`
import { createPublicClient, webSocket } from 'viem';
const z = (n: number) => '0x' + '0'.repeat(n);
const block = (n: number) => ({ number: '0x' + n.toString(16), hash: '0x' + n.toString(16).padStart(64, '1'), parentHash: z(64), nonce: '0x0000000000000000', sha3Uncles: z(64), logsBloom: z(512),
  transactionsRoot: z(64), stateRoot: z(64), receiptsRoot: z(64), miner: z(40), difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x', size: '0x1', gasLimit: '0x1c9c380', gasUsed: '0x0',
  timestamp: '0x65', mixHash: z(64), baseFeePerGas: '0x1', transactions: [], uncles: [] });
let conns = 0; const sockets = new Set<any>(); let subs = 0;
const s = Bun.serve({ port: 0, fetch(r, srv) { return srv.upgrade(r) ? undefined : new Response('x'); }, websocket: {
  open(ws) { conns++; sockets.add(ws); }, close(ws) { sockets.delete(ws); },
  message(ws, m) { const q = JSON.parse(String(m)); const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: q.id, result }));
    if (q.method === 'eth_blockNumber') reply('0x10');
    else if (q.method === 'eth_subscribe') { reply('0xsub' + ++subs); const id = '0xsub' + subs; let n = 0x20; const t = setInterval(() => { if (ws.readyState !== 1) return clearInterval(t); ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: id, result: block(n++) } })); }, 40); }
    else if (q.method === 'eth_getBlockByNumber') reply(block(parseInt(q.params[0], 16)));
    else if (q.method === 'eth_unsubscribe') reply(true); else reply(null); } } });
const c = createPublicClient({ transport: webSocket(`ws://127.0.0.1:${s.port}`, { reconnect: { delay: 50, attempts: 5 }, retryCount: 3, retryDelay: 50 }) });
console.log('1 request  eth_blockNumber =', await c.getBlockNumber());
const heads: bigint[] = [];
const un = c.watchBlocks({ onBlock: (b) => heads.push(b.number!), onError: (e) => console.log('watch err', e.message) });
await Bun.sleep(400); console.log('2 subscribe newHeads: received', heads.length, 'heads, first', heads[0]);
const before = heads.length; un(); await Bun.sleep(200);
console.log('3 unsubscribe: heads stopped', heads.length - before <= 1);
for (const ws of sockets) ws.close(); await Bun.sleep(300);
console.log('4 reconnect: request after server close =', await c.getBlockNumber(), '(connections opened:', conns + ')');
const un2 = c.watchBlocks({ onBlock: (b) => heads.push(b.number!), onError: () => {} }); const n2 = heads.length; await Bun.sleep(300);
console.log('5 resubscribe after reconnect: new heads', heads.length - n2); un2();
const rpc = await c.transport.getRpcClient(); await rpc.close(); await Bun.sleep(100);
console.log('6 client close: server sockets left', sockets.size);
s.stop(true); process.exit(0);
