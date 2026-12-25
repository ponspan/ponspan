import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUnits, formatUnits, isAddress, numberToHex } from 'viem';
import * as gecko from './gecko.js';
import * as pons from './pons.js';
import * as swap from './swap.js';
import * as orders from './orders.js';
import * as lighter from './lighter.js';
import * as launch from './launch.js';
import * as session from './session.js';
import { createLimiter } from './limit.js';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 4663;
const LAUNCH_API = 'https://launchapi.ponsfamily.com/v1';
// Set by keeper/fork.mjs only. The RPC has to be local, so a test page can never reach the real chain.
const FORK = process.env.PONSPAN_FORK === '1';
if (FORK && new URL(pons.RPC_URL).hostname !== '127.0.0.1') throw new Error('Test mode needs a local RPC.');
const FORK_METHODS = new Set(['eth_accounts', 'eth_chainId', 'eth_sendTransaction', 'eth_signTypedData_v4', 'personal_sign']);
// Real trading is on. LIVE_WALLET=0 is the switch that turns it off without a code change.
const LIVE = process.env.LIVE_WALLET !== '0';
const needLive = () => { if (!LIVE) throw fail(403, 'Live wallet trading is turned off on this site. Nothing was sent.'); };

const fail = (status, message) => Object.assign(new Error(message), { status });
const poolArg = (q, name = 'pool') => {
  const id = (q.get(name) ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(id)) throw fail(400, 'A valid pool id is required.');
  return id;
};

const raw = (q, name) => {
  const v = q.get(name) ?? '';
  if (!/^[1-9]\d{0,38}$/.test(v)) throw fail(400, `${name} is not a valid amount.`);
  if (BigInt(v) >= 2n ** 128n) throw fail(400, `${name} is not a valid amount.`);
  return BigInt(v);
};
const wireTx = (tx) => tx && { ...tx, value: numberToHex(tx.value) };
const hashArg = (q) => { const h = (q.get('hash') ?? '').toLowerCase(); if (!/^0x[0-9a-f]{64}$/.test(h)) throw fail(400, 'Unknown order or transaction.'); return h; };
const amountArg = (q) => { const t = q.get('amount') ?? ''; if (!/^\d{1,30}(\.\d{0,30})?$/.test(t)) throw fail(400, 'Enter the amount as a number, such as 0.5.'); return t; };
const owner = (q, req) => { const a = accountArg(q); session.needSession(req, a); return a; }; // this wallet has signed in
// Signed text names the site, so it only ever names a host this server really answers on.
const siteHost = (req) => (process.env.VERCEL ? process.env.SITE_HOST || 'ponspan.com' : req.headers.host);
const sideArg = (q) => { const s = q.get('side'); if (s !== 'buy' && s !== 'sell') throw fail(400, 'Choose buy or sell.'); return s; };
const accountArg = (q) => { const a = (q.get('account') ?? '').toLowerCase(); if (!isAddress(a)) throw fail(400, 'A wallet address is required.'); return a; };
function quoteError(e) {
  return /revert/i.test(e.message) ? fail(422, 'The pool cannot fill this size. Try a smaller amount.') : fail(503, 'The chain did not answer. Try again.');
}
function swapError(e) {
  const text = [e.shortMessage, e.details, e.message, e.walk?.((x) => x.data)?.data].map(String).join(' ');
  if (/0x8b063d73/i.test(text)) return fail(409, 'The price moved past your minimum, so nothing was sent. Review it again.');
  if (/insufficient funds|exceeds the balance/i.test(text)) return fail(422, 'Not enough ETH for this swap and its gas.');
  if (/revert/i.test(text)) return fail(422, 'The swap would fail on chain, so nothing was sent. Check your balance and try again.');
  return fail(503, 'The chain did not answer, so nothing was sent. Try again.');
}

async function launchApi(route, init = {}) {
  const res = await fetch(LAUNCH_API + route, {
    ...init, signal: AbortSignal.timeout(20000),
    headers: { 'user-agent': 'ponspan/0.1', 'content-type': 'application/json', ...init.headers },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw fail(res.status, body?.error?.message ?? `Launch API returned ${res.status}.`);
  return body;
}

const memo = new Map();
async function cached(name, ttl, fn) {
  const hit = memo.get(name);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await fn();
  if (memo.size > 200) memo.clear();
  memo.set(name, { value, at: Date.now() });
  return value;
}
const assets = () => cached('assets', 3600000, async () => (await launchApi('/quote-assets')).quote_assets);

const routes = {
  'GET /api/markets': async () => {
    const pools = await gecko.markets();
    const live = await cached('live', 4000, () => pons.livePrices(pools)).catch(() => ({}));
    return pools.map((p) => (live[p.id] ? { ...p, priceUsd: live[p.id].usd, onchain: true } : p));
  },
  // Any Pons pool by its id, or by its token's address.
  'GET /api/pool': async (q) => {
    const x = (q.get('q') ?? '').toLowerCase();
    return isAddress(x) ? gecko.poolByToken(x) : gecko.poolById(poolArg(q, 'q'));
  },
  'GET /api/prices': async (q) => {
    const ids = [...new Set((q.get('pools') ?? '').toLowerCase().split(','))].filter((x) => /^0x[0-9a-f]{64}$/.test(x)).slice(0, 25);
    if (!ids.length) throw fail(400, 'No pool ids given.');
    const pools = (await Promise.allSettled(ids.map(gecko.poolById))).flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    return cached(`p:${pools.map((p) => p.id).sort()}`, 1500, () => pons.livePrices(pools));
  },
  'GET /api/candles': (q) => {
    const tf = q.get('tf') ?? '15m';
    if (!Object.hasOwn(gecko.FRAMES, tf)) throw fail(400, 'Unknown timeframe.');
    return gecko.candles(poolArg(q), tf);
  },
  'GET /api/trades': (q) => gecko.trades(poolArg(q)),
  // Real swaps. Amounts are in the asset being spent; the browser wallet signs.
  'GET /api/balances': async (q) => {
    const pool = await gecko.poolById(poolArg(q)), b = await swap.balances(pool, accountArg(q));
    return { native: String(b.native), token: String(b.token), quote: String(b.quote), quoteNative: b.quoteNative, tokenDecimals: pool.token.decimals, quoteDecimals: pool.quote.decimals };
  },
  'GET /api/swap/quote': async (q) => {
    const pool = await gecko.poolById(poolArg(q)), side = sideArg(q), text = q.get('amount') ?? '', slippage = Number(q.get('slippage'));
    if (!/^\d{1,30}(\.\d{0,30})?$/.test(text)) throw fail(400, 'Enter the amount as a number, such as 0.5.');
    if (!(slippage >= 0.1 && slippage <= 20)) throw fail(400, 'Set slippage between 0.1 and 20%.');
    const [spend, get] = side === 'buy' ? [pool.quote, pool.token] : [pool.token, pool.quote];
    const amountIn = parseUnits(text, spend.decimals);
    if (amountIn === 0n) throw fail(400, 'Enter an amount above zero.');
    const [out, prices, fees] = await Promise.all([
      pons.quote(pool, side, amountIn).catch((e) => { throw quoteError(e); }), pons.livePrices([pool]), pons.poolFees(pool).catch(() => null),
    ]);
    const minOut = out * BigInt(Math.round((100 - slippage) * 100)) / 10000n;
    if (minOut === 0n) throw fail(422, 'That amount is too small to fill.');
    if (!prices[pool.id]) throw fail(503, 'No live price for this pool.');
    const inNum = Number(text), outNum = Number(formatUnits(out, get.decimals));
    const [tokens, quoteAmount] = side === 'buy' ? [outNum, inNum] : [inNum, outNum];
    const ratio = quoteAmount / tokens / prices[pool.id].quote;
    return {
      amountIn: String(amountIn), minOut: String(minOut), minOutNum: Number(formatUnits(minOut, get.decimals)), inNum, outNum, tokens,
      usd: pool.quoteUsd ? quoteAmount * pool.quoteUsd : null, price: pool.quoteUsd ? quoteAmount / tokens * pool.quoteUsd : null, costPct: (side === 'buy' ? ratio - 1 : 1 - ratio) * 100,
      feePct: fees ? (fees.hookFeeBps + fees.creatorTaxBps) / 100 : null,
    };
  },
  'GET /api/live': () => ({ enabled: LIVE }),
  'GET /api/swap/step': async (q) => {
    needLive();
    const pool = await gecko.poolById(poolArg(q));
    const { kind, tx } = await swap.nextStep({ pool, side: sideArg(q), amountIn: raw(q, 'amountIn'), minOut: raw(q, 'minOut'), account: accountArg(q), reservedFor: orders.reservedForSwap }).catch((e) => { throw e.status ? e : swapError(e); });
    return { kind, tx: wireTx(tx) };
  },
  'GET /api/swap/receipt': async (q) => {
    const hash = q.get('hash') ?? '';
    if (!/^0x[0-9a-f]{64}$/i.test(hash)) throw fail(400, 'Unknown transaction.');
    const pool = await gecko.poolById(poolArg(q)), side = sideArg(q), r = await swap.receipt(hash, pool, side, accountArg(q));
    return { status: r.status, received: r.received && Number(formatUnits(r.received, (side === 'buy' ? pool.token : pool.quote).decimals)) };
  },
  // Limit and TWAP orders. The wallet signs them; the keeper fills them.
  'GET /api/orders/info': () => orders.info(),
  'GET /api/session': (q, body, req) => session.begin(siteHost(req), accountArg(q)),
  'POST /api/session': (q, body, req) => {
    let b; try { b = JSON.parse(body); } catch { throw fail(400, 'Send JSON.'); }
    return session.finish(siteHost(req), b ?? {});
  },
  'GET /api/orders': (q, body, req) => orders.list(owner(q, req), gecko.poolById),
  'POST /api/orders': (q, body) => { needLive(); return orders.submit(body); },
  'GET /api/orders/draft': async (q) => {
    const pool = await gecko.poolById(poolArg(q)), type = q.get('type'), n = (k) => Number(q.get(k));
    if (type !== 'limit' && type !== 'twap') throw fail(400, 'Choose limit or TWAP.');
    return orders.draft(pool, { type, side: sideArg(q), amount: amountArg(q), price: n('price'), floorPct: n('floor'), slices: n('slices'), minutes: n('minutes'), days: n('days'), account: q.get('account') ? accountArg(q) : null });
  },
  'GET /api/orders/step': async (q, body, req) => {
    needLive();
    const account = owner(q, req);
    if (q.has('hash')) { const s = await orders.fundingFor(account, hashArg(q)); return { ...s, tx: wireTx(s.tx) }; }
    const token = q.get('token') ?? '';
    if (!isAddress(token)) throw fail(400, 'Unknown token.');
    const s = await orders.nextFunding({ account, token, amount: raw(q, 'amountIn'), deadline: Number(raw(q, 'deadline')) });
    return { ...s, tx: wireTx(s.tx) };
  },
  'GET /api/orders/cancel': async (q, body, req) => ({ tx: wireTx(await orders.cancelTx(owner(q, req), hashArg(q))) }),
  'GET /api/orders/weth': async (q, body, req) => { const w = await orders.spareWeth(owner(q, req)); return { spare: formatUnits(w.spare, 18), tx: wireTx(w.tx) }; },
  'GET /api/receipt': async (q) => ({ status: await swap.status(hashArg(q)) }),
  'GET /api/launch/status': () => cached('status', 15000, async () => { const [s, fee] = await Promise.all([launchApi('/status'), launch.fee()]); return { gas_price_gwei: s.gas_price_gwei, fee }; }),
  'GET /api/launch/assets': () => assets(),
  // Stock and perpetual markets, for reading only.
  'GET /api/stocks': async () => lighter.stocks(await assets()),
  'GET /api/perps': () => lighter.perps(),
  // What a wallet needs to fund perpetual trading: its USDG, and what Lighter's contract may already take of it.
  'GET /api/perps/wallet': async (q) => { const w = await swap.marginOf(accountArg(q)); return { usdg: String(w.usdg), allowance: String(w.allowance), eth: String(w.eth), pool: pons.USDG_POOL }; },
  'GET /api/board/candles': (q) => {
    const id = q.get('market') ?? '', tf = q.get('tf') ?? '1h';
    if (!/^\d{1,6}$/.test(id) || !Object.hasOwn(lighter.FRAMES, tf)) throw fail(400, 'Unknown market or timeframe.');
    return lighter.candles(Number(id), tf);
  },
  // A launch is signed and paid by the visitor's own wallet.
  'POST /api/launch/build': async (q, body) => {
    needLive();
    let b; try { b = JSON.parse(body); } catch { throw fail(400, 'Send JSON.'); }
    const r = await launch.build(b);
    return { ...r, tx: wireTx(r.tx) };
  },
  'GET /api/launch/created': (q) => launch.created(hashArg(q)),
};

if (FORK) routes['POST /api/fork/rpc'] = async (q, body) => {
  if (!FORK_METHODS.has(JSON.parse(body).method)) throw fail(400, 'Not available in the test wallet.');
  return (await fetch(pons.RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).json();
};
const forkPage = (html) => html.replace('<html', '<html data-fork').replace('<body>', '<body><p class="fork">Local test copy. Balances and trades here are not real.</p><script type="module" src="/fork-wallet.js"></script>');

const limited = createLimiter();
const nm = (p) => path.join(ROOT, 'node_modules', p);
export const FILES = {
  '/': 'public/index.html', '/trade': 'public/trade.html', '/launch': 'public/launch.html', '/stocks': 'public/stocks.html', '/perps': 'public/perps.html', '/terms': 'public/terms.html', '/check': 'public/check.html',
  ...(FORK && { '/fork-wallet.js': 'keeper/fork-wallet.js' }),
  '/vendor/lighter/go-runtime.js': 'vendor/lighter/go-runtime.js', '/vendor/lighter/signer.bin': 'vendor/lighter/signer.bin', '/vendor/lighter/LICENSE': 'vendor/lighter/LICENSE',
  '/vendor/charts.js': nm('lightweight-charts/dist/lightweight-charts.standalone.production.mjs'),
  '/fonts/serif.woff2': nm('@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2'),
  '/fonts/serif-italic.woff2': nm('@fontsource/instrument-serif/files/instrument-serif-latin-400-italic.woff2'),
  '/fonts/sans.woff2': nm('@fontsource-variable/schibsted-grotesk/files/schibsted-grotesk-latin-wght-normal.woff2'),
  '/fonts/mono.woff2': nm('@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2'),
  '/fonts/mono-500.woff2': nm('@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2'),
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.bin': 'application/octet-stream', '': 'text/plain; charset=utf-8' };

async function readBody(req) {
  // Requiring JSON forces a CORS preflight, so other sites cannot post through this server.
  if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw fail(415, 'Send JSON.');
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 1e5) throw fail(413, 'That request is too large.'); chunks.push(c); }
  return Buffer.concat(chunks);
}

// Seconds a shared cache may reuse an answer. This keeps a hosted copy inside GeckoTerminal's rate limit.
const SHARED = { '/api/markets': 20, '/api/candles': 30, '/api/trades': 20, '/api/prices': 2, '/api/stocks': 4, '/api/perps': 4, '/api/board/candles': 15, '/api/launch/status': 15, '/api/launch/assets': 3600 };

const CSP = "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
// Only the perpetuals page may run the WebAssembly signer and talk to Lighter.
export const csp = (page) => (page === '/perps' ? `${CSP}; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https://api.rh.lighter.xyz${FORK ? ' https://api.rh-testnet.lighter.xyz' : ''}` : CSP);

export async function handle(req, res) {
  const send = (status, body, type = 'application/json') => {
    const shared = status === 200 && req.method === 'GET' && SHARED[req.url.split('?')[0]];
    res.writeHead(status, {
      'content-type': type, 'cache-control': type === 'font/woff2' ? 'max-age=604800' : shared ? `public, max-age=0, s-maxage=${shared}` : 'no-cache', 'x-content-type-options': 'nosniff',
      'content-security-policy': csp(req.url.split('?')[0]), 'referrer-policy': 'same-origin',
    });
    res.end(body);
  };
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      const route = routes[`${req.method} ${url.pathname}`];
      // On Vercel this header is set by the host, so a visitor cannot choose it. A local copy has one user.
      const wait = process.env.VERCEL ? limited(req.headers['x-real-ip'], req.method === 'POST' ? 'write' : 'read') : 0;
      if (wait) { res.setHeader('retry-after', wait); throw fail(429, `Too many requests. Try again in ${wait} seconds.`); }
      if (!route) throw fail(404, 'Not found.');
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      return send(200, orders.toJson(await route(url.searchParams, body, req)));
    }
    let file = FILES[url.pathname];
    if (!file && /^\/[\w-]+\.(js|css|svg)$/.test(url.pathname)) file = `public${url.pathname}`;
    if (!file) throw fail(404, 'Not found.');
    const full = path.isAbsolute(file) ? file : path.join(ROOT, file);
    const data = await readFile(full);
    send(200, FORK && full.endsWith('.html') ? forkPage(String(data)) : data, TYPES[path.extname(full)]);
  } catch (e) {
    const status = e.code === 'ENOENT' ? 404 : e.status ?? 502;
    if (status >= 500) console.error(req.method, req.url, e.shortMessage ?? e.message);
    send(status, JSON.stringify({ error: e.status ? e.message : 'Something upstream failed. Try again.' }));
  }
}
// Another site can point its own domain at 127.0.0.1 and then pass for this
// origin in the browser, so only local host names are answered.
export function localOnly(req, res) {
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) return handle(req, res);
  res.writeHead(421, { 'content-type': 'text/plain' }).end('Open this copy through localhost.');
}
if (process.argv[1] === fileURLToPath(import.meta.url)) http.createServer(localOnly).listen(PORT, '127.0.0.1', () => console.log(`Ponspan on http://localhost:${PORT}  (rpc ${pons.RPC_URL})`));
