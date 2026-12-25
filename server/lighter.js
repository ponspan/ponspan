// Stock and perpetual markets on Robinhood Chain, read from Lighter's public API. Read only: orders
// go from the visitor's browser to Lighter (public/perps-client.js). Pons' Launch API supplies the list of stock tokens and their contract addresses.
import { directOf } from './pons.js';
const BASE = process.env.LIGHTER_API || 'https://api.rh.lighter.xyz/api/v1'; // the local test copy points this at the testnet
const cache = new Map();

/** Reuses an answer for `ttl` ms and keeps serving the last good one while the source is down, up to 5 minutes. */
async function get(path, ttl) {
  const hit = cache.get(path) ?? {};
  if (hit.data && Date.now() - hit.at < ttl) return hit.data;
  hit.pending ??= (async () => {
    try {
      const res = await fetch(BASE + path, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      const body = await res.json().catch(() => null);
      if (!res.ok || body?.code !== 200) throw Object.assign(new Error('Lighter did not answer. Try again in a moment.'), { status: 503 });
      Object.assign(hit, { data: body, at: Date.now() });
      return body;
    } catch (e) {
      if (hit.data && Date.now() - hit.at < 300_000) return hit.data;
      throw e.status ? e : Object.assign(new Error('Lighter did not answer. Try again in a moment.'), { status: 503 });
    } finally { hit.pending = null; }
  })();
  if (cache.size > 300) cache.clear();
  cache.set(path, hit);
  return hit.pending;
}
const num = (v) => (v == null || v === '' || !Number.isFinite(+v) ? null : +v);
const books = () => get('/orderBookDetails', 4000);
const live = (list) => (list ?? []).filter((m) => m.status === 'active');
const TRADE = 'https://robinhoodchain.lighter.xyz';

function toPerp(m, funding) {
  const mark = num(m.mark_price), oi = num(m.open_interest);
  return {
    id: m.market_id, symbol: m.symbol, price: mark ?? num(m.last_trade_price), index: num(m.index_price), change24h: num(m.daily_price_change), volume24h: num(m.daily_quote_token_volume),
    openInterest: mark != null && oi != null ? mark * oi : null, leverage: m.min_initial_margin_fraction ? Math.round(10000 / m.min_initial_margin_fraction) : null,
    funding8h: funding.has(m.market_id) ? funding.get(m.market_id) * 100 : null, url: `${TRADE}/trade/${encodeURIComponent(m.symbol)}`,
  };
}
export async function perps() {
  const [b, f] = await Promise.all([books(), get('/funding-rates', 30000).catch(() => null)]);
  const funding = new Map((f?.funding_rates ?? []).filter((x) => x.exchange === 'lighter').map((x) => [x.market_id, x.rate])); // a fraction per 8 hours
  return live(b.order_book_details).map((m) => toPerp(m, funding)).sort((a, z) => (z.volume24h ?? 0) - (a.volume24h ?? 0));
}

/** Every stock token Pons accepts as a launch pair, with its spot book where Lighter has one. */
export async function stocks(assets) {
  const b = await books();
  const spot = new Map(live(b.spot_order_book_details).map((m) => [m.symbol.replace(/\/USDG$/, '').replace(/^rh(?=[A-Z])/, ''), m]));
  const perp = new Map(live(b.order_book_details).map((m) => [m.symbol, m]));
  return assets.filter((a) => a.name.includes(' • ') && /^0x[0-9a-f]{40}$/i.test(a.pair_token)).map((a) => {
    const m = spot.get(a.symbol), p = perp.get(a.symbol);
    return {
      id: m?.market_id ?? null, symbol: a.symbol, name: a.name.split(' • ')[0], address: a.pair_token.toLowerCase(), price: num(m?.last_trade_price) || null,
      change24h: m ? num(m.daily_price_change) : null, volume24h: m ? num(m.daily_quote_token_volume) : null, perp: p ? num(p.mark_price) : null, pool: directOf(a.pair_token), url: m ? TRADE : null,
    };
  }).sort((x, y) => (y.volume24h ?? -1) - (x.volume24h ?? -1) || x.symbol.localeCompare(y.symbol));
}

export const FRAMES = { '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
export async function candles(id, tf) {
  const b = await books();
  if (![...live(b.order_book_details), ...live(b.spot_order_book_details)].some((m) => m.market_id === id)) throw Object.assign(new Error('Unknown market.'), { status: 404 });
  const step = FRAMES[tf], end = Math.ceil(Date.now() / 1000 / step) * step; // a rounded end keeps the cache key stable
  const r = await get(`/candles?market_id=${id}&resolution=${tf}&start_timestamp=${(end - 300 * step) * 1000}&end_timestamp=${end * 1000}&count_back=300`, 15000);
  const byTime = new Map((r.c ?? []).map((c) => [Math.floor(c.t / 1000), { time: Math.floor(c.t / 1000), open: c.o, high: c.h, low: c.l, close: c.c, volume: c.V }]));
  return [...byTime.values()].sort((a, z) => a.time - z.time);
}
