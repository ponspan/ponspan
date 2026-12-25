// Runs the keeper and a local endpoint that accepts signed orders.
import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, http as rpc, isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { client, RPC_URL } from '../server/pons.js';
import { MIN_FEE, createKeeper } from './keeper.js';
import { CHAIN_ID, toJson } from './orders.js';
import { openStore } from './store.js';

const { ORDERS_ADDRESS, KEEPER_KEY, KEEPER_TOKEN } = process.env;
const PORT = Number(process.env.KEEPER_PORT || process.env.PORT) || 4664, EVERY = Number(process.env.KEEPER_EVERY_MS) || 3000;
const DATA = process.env.KEEPER_DATA || path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'orders.json');
const quit = (m) => { console.error(m); process.exit(1); };

if (KEEPER_TOKEN && KEEPER_TOKEN.length < 32) quit('KEEPER_TOKEN must have at least 32 characters.');
if (!isAddress(ORDERS_ADDRESS ?? '')) quit('Set ORDERS_ADDRESS to the deployed PonspanOrders contract.');
if ((await client.getChainId()) !== CHAIN_ID) quit(`The RPC is not chain ${CHAIN_ID}.`);
if (!(await client.getCode({ address: ORDERS_ADDRESS }))) quit('There is no contract at ORDERS_ADDRESS.');

const wallet = KEEPER_KEY ? createWalletClient({ account: privateKeyToAccount(KEEPER_KEY), chain: client.chain, transport: rpc(RPC_URL) }) : null;
const store = openStore(DATA);
const keeper = createKeeper({ contract: ORDERS_ADDRESS, store, wallet });

async function body(req) {
  if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw Object.assign(new Error('Send JSON.'), { status: 415 });
  let text = '';
  for await (const c of req) { text += c; if (text.length > 16384) throw Object.assign(new Error('Too large.'), { status: 413 }); }
  try { return JSON.parse(text) ?? {}; } catch { throw Object.assign(new Error('Send JSON.'), { status: 400 }); }
}
// Open orders reveal prices and sizes. Without KEEPER_TOKEN only this machine can reach the endpoint; with it, any
// caller must hold the token, which only the site's server has. The site checks which wallet is asking.
const digest = (s) => createHash('sha256').update(s).digest();
const allowed = (req) => (KEEPER_TOKEN
  ? timingSafeEqual(digest(req.headers.authorization ?? ''), digest(`Bearer ${KEEPER_TOKEN}`))
  : /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? ''));
const LOW_GAS = 300_000_000_000_000n; // ten fills at the gas ceiling
let lastTick = Date.now(), gas = null, stopping = false;

const server = http.createServer(async (req, res) => {
  const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(toJson(value)); };
  try {
    const url = new URL(req.url, 'http://localhost');
    // For the host and an uptime monitor. /health/gas also fails when the keeper wallet needs a top-up.
    const alive = Date.now() - lastTick < 120_000, funded = !wallet || (gas !== null && gas >= LOW_GAS);
    if (url.pathname === '/health') return send(alive ? 200 : 503, { alive });
    if (url.pathname === '/health/gas') return send(alive && funded ? 200 : 503, { alive, funded });
    if (!allowed(req)) return send(KEEPER_TOKEN ? 401 : 421, { error: 'Not allowed.' });
    if (url.pathname === '/info') return send(200, { contract: ORDERS_ADDRESS, executor: keeper.executor ?? null, minFee: MIN_FEE });
    if (url.pathname !== '/orders') return send(404, { error: 'Not found.' });
    if (req.method === 'POST') { const { order, signature } = await body(req); return send(200, { hash: await keeper.submit(order, signature) }); }
    const maker = (url.searchParams.get('maker') ?? '').toLowerCase();
    if (!isAddress(maker)) return send(400, { error: 'A wallet address is required.' });
    send(200, store.all().filter((r) => r.order.maker === maker).map(({ signature, ...r }) => r));
  } catch (e) {
    if (!e.status) console.error(e.shortMessage ?? e.message);
    send(e.status ?? 503, { error: e.status ? e.message : 'The chain did not answer. Try again.' });
  }
});
server.listen(PORT, KEEPER_TOKEN ? '0.0.0.0' : '127.0.0.1', () => console.log(`Keeper on port ${PORT}${KEEPER_TOKEN ? ' (token required)' : ' (this machine only)'}, ${wallet ? `executor ${keeper.executor}` : 'watch only (no KEEPER_KEY)'}`));

// A restart waits for the pass in progress, so a fill that was just sent is still booked.
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { if (stopping) process.exit(0); stopping = true; server.close(); });
for (let pass = 0; !stopping; pass++) {
  await keeper.tick().then(() => { lastTick = Date.now(); }, (e) => console.error('tick failed:', e.shortMessage ?? e.message));
  if (wallet && pass % 20 === 0) {
    if (!stopping) await keeper.collect().catch((e) => console.error('fees not unwrapped:', e.shortMessage ?? e.message));
    gas = await client.getBalance({ address: keeper.executor }).catch(() => gas);
    if (gas !== null && gas < LOW_GAS) console.error(`Low gas: ${keeper.executor} holds ${gas} wei. Orders stop when it runs out.`);
  }
  await new Promise((r) => setTimeout(r, EVERY));
}
process.exit(0);
