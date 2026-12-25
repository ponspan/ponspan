// GeckoTerminal public API: Pons pool lists, candles and trades.
// The keyless tier is tightly rate limited, so calls share one budget and stale data beats no data.
import { DIRECT, directOf, launchedPool, livePrices, poolExists } from './pons.js';

const BASE = 'https://api.geckoterminal.com/api/v2/networks/robinhood';
const BURST = 6, REFILL_MS = 2500, MAX_ENTRIES = 400;

const cache = new Map();
const MAX_WAITING = 8; // more than this and a caller would time out anyway
let waiting = 0, tokens = BURST, last = Date.now(), pausedUntil = 0, chainOfWaits = Promise.resolve();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function takeSlot() {
  const run = chainOfWaits.then(async () => {
    const pause = pausedUntil - Date.now();
    if (pause > 0) await sleep(pause);
    const now = Date.now();
    tokens = Math.min(BURST, tokens + (now - last) / REFILL_MS);
    last = now;
    if (tokens < 1) { await sleep((1 - tokens) * REFILL_MS); tokens = 1; last = Date.now(); }
    tokens -= 1;
  });
  chainOfWaits = run;
  return run;
}

async function load(path, vital) {
  // Lookups are refused when the line is long, so nobody can queue junk in front of the market list.
  if (!vital && waiting >= MAX_WAITING) throw Object.assign(new Error('Market data is busy. Try again in a moment.'), { status: 503 });
  waiting += 1;
  try { await takeSlot(); } finally { waiting -= 1; }
  const res = await fetch(BASE + path, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (res.status === 429) pausedUntil = Date.now() + 15000;
  if (!res.ok) throw Object.assign(new Error(`Market data is unavailable (${res.status}).`), { status: res.status === 404 ? 404 : 503 });
  return Object.assign(await res.json(), { at: Date.now() });
}

async function get(path, ttl, vital = false) {
  const hit = cache.get(path);
  if (hit?.data && Date.now() - hit.at < ttl) return hit.data;
  if (hit?.pending) return hit.data ?? hit.pending;
  const entry = hit ?? {};
  entry.pending = load(path, vital)
    .then((data) => { entry.data = data; entry.at = Date.now(); return data; })
    .finally(() => { entry.pending = null; });
  cache.set(path, entry);
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
  if (entry.data) { entry.pending.catch(() => {}); return entry.data; } // refresh behind stale data
  return entry.pending;
}

const num = (v) => (v == null || v === '' || !Number.isFinite(+v) ? null : +v);
const registry = new Map();

function toPools(json, version) {
  const byId = new Map((json.included ?? []).map((t) => [t.id, t.attributes]));
  const list = Array.isArray(json.data) ? json.data : [json.data];
  return list.flatMap((p) => {
    const a = p.attributes;
    const t = byId.get(p.relationships.base_token.data.id), q = byId.get(p.relationships.quote_token.data.id);
    if (!t || !q || !/^0x[0-9a-f]{64}$/i.test(a.address)) return [];
    const side = (x) => ({ address: x.address, name: x.name, symbol: x.symbol, decimals: x.decimals ?? 18, image: /^https:\/\//.test(x.image_url ?? '') ? x.image_url : null });
    const pool = {
      id: a.address.toLowerCase(), version, at: json.at, token: side(t), quote: side(q), createdAt: a.pool_created_at,
      priceUsd: num(a.base_token_price_usd), quoteUsd: num(a.quote_token_price_usd),
      change24h: num(a.price_change_percentage?.h24), change1h: num(a.price_change_percentage?.h1),
      volume24h: num(a.volume_usd?.h24), liquidity: num(a.reserve_in_usd), fdv: num(a.fdv_usd),
      trades24h: (a.transactions?.h24?.buys ?? 0) + (a.transactions?.h24?.sells ?? 0),
    };
    if (!(registry.get(pool.id)?.at > pool.at)) registry.set(pool.id, pool);
    return [pool];
  });
}

const DEX = { v3: 'pons-v3', v2: 'pons-v2-dex' };

export async function markets() {
  const parts = await Promise.allSettled(Object.entries(DEX).map(async ([v, dex]) =>
    toPools(await get(`/dexes/${dex}/pools?page=1&sort=h24_volume_usd_desc&include=base_token,quote_token`, 60000, true), v)));
  const ok = parts.filter((p) => p.status === 'fulfilled').flatMap((p) => p.value);
  if (!ok.length) throw parts.find((p) => p.status === 'rejected')?.reason ?? new Error('No pools returned.');
  return ok.sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0));
}

async function lookup(id) {
  const json = await get(`/pools/${id}?include=base_token,quote_token`, 60000);
  const dex = json.data.relationships.dex.data.id;
  const version = Object.keys(DEX).find((v) => DEX[v] === dex);
  if (!version) throw Object.assign(new Error('Not a Pons pool.'), { status: 404 });
  toPools(json, version);
}
const blank = { change24h: null, change1h: null, volume24h: null, liquidity: null, fdv: null, trades24h: 0 };
const pairUsd = async (quote) => (await markets().catch(() => [])).find((p) => p.quoteUsd && p.quote.address.toLowerCase() === quote)?.quoteUsd ?? null;
async function directPool(id) {
  const { token, quote, stock } = DIRECT.get(id), pool = { ...blank, id, version: 'v4', stock, at: Date.now(), createdAt: null, token, quote, quoteUsd: quote.symbol === 'USDG' ? 1 : await pairUsd(quote.address), priceUsd: null };
  pool.priceUsd = (await livePrices([pool]).catch(() => ({})))[id]?.usd ?? null;
  return pool;
}
export async function poolById(id) {
  if (DIRECT.has(id)) return directPool(id);
  if (!registry.has(id)) {
    // The chain answers first: a made-up id must not spend the market data budget.
    if (!await poolExists(id)) throw Object.assign(new Error('Pool not found.'), { status: 404 });
    await lookup(id);
  } else if (Date.now() - registry.get(id).at > 120_000) {
    // Its dollar price is old. The list covers most pools; the rest are looked up. Old data beats none.
    await markets().catch(() => {});
    if (Date.now() - registry.get(id).at > 120_000) await lookup(id).catch(() => {});
  }
  const pool = registry.get(id);
  if (!pool) throw Object.assign(new Error('Pool not found.'), { status: 404 });
  return pool;
}

/** Finds a Pons pool by token address: the factory answers for v3, the indexer for v2. */
export async function poolByToken(token) {
  if (directOf(token)) return poolById(directOf(token));
  const known = [...registry.values()].filter((p) => p.token.address.toLowerCase() === token).sort((a, b) => (b.liquidity ?? 0) - (a.liquidity ?? 0))[0];
  if (known) return poolById(known.id);
  const own = await launchedPool(token);
  if (own) {
    const listed = await lookup(own.id).then(() => registry.get(own.id)).catch(() => null);
    if (listed) return listed;
    // Too new for the indexer. The dollar price of its pair comes from any listed pool with the same pair.
    const pool = { ...own, ...blank, at: Date.now(), createdAt: new Date().toISOString(), quoteUsd: await pairUsd(own.quote.address), priceUsd: null };
    pool.priceUsd = (await livePrices([pool]).catch(() => ({})))[own.id]?.usd ?? null;
    registry.set(own.id, pool);
    return pool;
  }
  const json = await get(`/tokens/${token}/pools?include=base_token,quote_token,dex`, 60000).catch((e) => { if (e.status === 404) return null; throw e; });
  for (const [version, dex] of Object.entries(DEX)) {
    const data = (json?.data ?? []).filter((p) => p.relationships.dex.data.id === dex);
    const [best] = toPools({ ...json, data }, version).filter((p) => p.token.address.toLowerCase() === token).sort((a, b) => (b.liquidity ?? 0) - (a.liquidity ?? 0));
    if (best) return best;
  }
  throw Object.assign(new Error('That is not a Pons token or listed stock with an open pool.'), { status: 404 });
}

export const FRAMES = { '1m': ['minute', 1], '5m': ['minute', 5], '15m': ['minute', 15], '1h': ['hour', 1], '4h': ['hour', 4], '1d': ['day', 1] };

export async function candles(id, tf) {
  const [unit, n] = FRAMES[tf];
  const json = await get(`/pools/${id}/ohlcv/${unit}?aggregate=${n}&limit=300&currency=usd&token=${DIRECT.get(id)?.token.address ?? 'base'}`, 30000);
  const seen = new Set();
  return json.data.attributes.ohlcv_list
    .filter(([t]) => !seen.has(t) && seen.add(t))
    .map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume }))
    .sort((a, b) => a.time - b.time);
}

export async function trades(id) {
  const pool = await poolById(id);
  const json = await get(`/pools/${id}/trades`, 15000);
  return json.data.slice(0, 60).map(({ attributes: a }) => {
    const buy = a.to_token_address.toLowerCase() === pool.token.address.toLowerCase();
    return {
      time: a.block_timestamp, side: buy ? 'buy' : 'sell', usd: num(a.volume_in_usd),
      amount: num(buy ? a.to_token_amount : a.from_token_amount),
      price: num(buy ? a.price_to_in_usd : a.price_from_in_usd), tx: a.tx_hash, wallet: a.tx_from_address,
    };
  });
}
