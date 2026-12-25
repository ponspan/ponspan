// Stocks and Perpetuals share this page script. Stock tokens trade on /trade; perps-trade.js adds the trading on Perpetuals.
import { createChart, CandlestickSeries } from './vendor/charts.js';
import { $, h, fill, api, price, big, pct, tone } from './common.js';

const PERPS = location.pathname.startsWith('/perps');
const EXPLORER = 'https://robinhoodchain.blockscout.com/token/';
const desk = PERPS ? await import('./perps-trade.js') : null;
let rows = [], pools = [], picked = null, tf = '1h', sort = 'volume24h', loaded = false, drawn = '';

const cash = (n) => (n == null ? '–' : `$${big(n)}`);
const rate = (n) => (n == null ? '–' : `${n > 0 ? '+' : ''}${n.toFixed(4)}%`);
const COLS = PERPS
  ? [['Market', (r) => h('b', {}, r.symbol)], ['Mark price', (r) => price(r.price), 'price'], ['24h', (r) => h('span', { class: tone(r.change24h) }, pct(r.change24h)), 'change24h'], ['Volume 24h', (r) => cash(r.volume24h), 'volume24h'], ['Open interest', (r) => cash(r.openInterest), 'openInterest'], ['Funding, 8h', (r) => rate(r.funding8h), 'funding8h']]
  : [['Stock', (r) => h('span', { class: 'name' }, h('b', {}, r.symbol), h('small', {}, r.name))], ['Token price', (r) => price(r.price), 'price'], ['24h', (r) => h('span', { class: tone(r.change24h) }, pct(r.change24h)), 'change24h'], ['Volume 24h', (r) => cash(r.volume24h), 'volume24h'], ['Perp price', (r) => price(r.perp), 'perp']];

function renderTable() {
  const q = $('#find').value.trim().toLowerCase();
  const shown = rows.filter((r) => [r.symbol, r.name, r.address].some((x) => x?.toLowerCase().includes(q))).sort((a, b) => (b[sort] ?? -Infinity) - (a[sort] ?? -Infinity));
  $('#rows').replaceChildren(shown.length ? h('table', {}, h('thead', {}, h('tr', {}, COLS.map(([name, , key]) => h('th', { 'aria-sort': key === sort ? 'descending' : null }, key ? h('button', { onclick: () => { sort = key; renderTable(); } }, name) : name)))),
    h('tbody', {}, shown.map((r) => h('tr', { 'aria-current': r.symbol === picked?.symbol ? 'true' : null, onclick: () => pick(r) }, COLS.map(([, cell], i) => h('td', {}, i ? cell(r) : h('button', { onclick: (e) => { e.stopPropagation(); pick(r); } }, cell(r)))))))) : h('p', { class: 'empty' }, loaded ? 'No market matches that search.' : 'Loading markets…'));
}

const chart = createChart($('#chart'), {
  autoSize: true, layout: { background: { color: 'transparent' }, textColor: '#7f8a9d', fontFamily: '"IBM Plex Mono", monospace', fontSize: 11 },
  grid: { vertLines: { color: '#191e29' }, horzLines: { color: '#191e29' } }, rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, timeVisible: true }, handleScroll: { vertTouchDrag: false },
});
const bars = chart.addSeries(CandlestickSeries, { upColor: '#5b9dff', borderUpColor: '#5b9dff', wickUpColor: '#5b9dff', downColor: '#10131a', borderDownColor: '#f08a72', wickDownColor: '#f08a72', priceFormat: { type: 'custom', formatter: price, minMove: 1e-8 } });

async function loadChart() {
  const key = `${picked.id}:${tf}`, note = $('#note'), current = () => key === `${picked.id}:${tf}`;
  if (picked.id == null) { bars.setData([]); drawn = ''; note.textContent = `${picked.symbol} has no spot market on Lighter yet.`; return; }
  if (drawn !== key) { bars.setData([]); note.textContent = 'Loading candles…'; }
  try {
    const data = await api(`board/candles?market=${picked.id}&tf=${tf}`);
    if (!current()) return;
    bars.setData(data); note.textContent = data.length ? '' : 'No trades in this timeframe yet.';
    if (drawn !== key) chart.timeScale().setVisibleLogicalRange({ from: Math.max(-10, data.length - 90), to: data.length + 4 });
    drawn = key;
  } catch (e) { if (current() && drawn !== key) note.textContent = e.message; }
}

function renderPicked() {
  const r = picked, row = (k, v) => h('div', {}, h('dt', {}, k), h('dd', {}, v)), paired = pools.filter((p) => p.quote.address.toLowerCase() === r.address);
  fill($('#picked'),
    h('div', { class: 'top' }, h('h2', {}, r.symbol), h('span', { class: 'live' }, price(r.price)), h('span', { class: `num ${tone(r.change24h)}` }, pct(r.change24h))),
    h('dl', { class: 'est' }, PERPS
      ? [row('Index price', price(r.index)), row('Open interest', cash(r.openInterest)), row('Funding, per 8h', rate(r.funding8h)), row('Max leverage', r.leverage ? `${r.leverage}x` : '–')]
      : [row('Company', r.name), row('Volume 24h', cash(r.volume24h)), row('Token', h('a', { href: EXPLORER + r.address, target: '_blank', rel: 'noopener' }, `${r.address.slice(0, 8)}…${r.address.slice(-6)}`))]),
    !PERPS && (r.pool || r.perp) && h('div', { class: 'links' }, r.pool && h('a', { class: 'btn solid', href: `/trade?pool=${r.pool}` }, `Buy or sell ${r.symbol}`), r.perp && h('a', { class: r.pool ? 'btn' : 'btn solid', href: `/perps?m=${encodeURIComponent(r.symbol)}` }, `Long or short ${r.symbol}`)),
    PERPS || r.pool || r.perp ? null : r.url ? h('a', { class: 'btn solid', href: r.url, target: '_blank', rel: 'noopener' }, 'Open spot markets on Lighter') : h('p', { class: 'dim' }, 'You cannot trade this one on Ponspan yet. Its pools are too thin.'),
    !PERPS && paired.length > 0 && h('div', {}, h('p', { class: 'lab' }, `Pons tokens priced in ${r.symbol}`), h('div', { class: 'links' }, paired.map((p) => h('a', { href: `/trade?pool=${p.id}` }, p.token.symbol)))));
}
function pick(r) {
  const same = picked?.symbol === r.symbol;
  picked = r; renderPicked(); renderTable(); desk?.setMarket(r, rows);
  if (!same) { history.replaceState(null, '', `${location.pathname}?m=${encodeURIComponent(r.symbol)}`); loadChart(); }
}

async function load() {
  try {
    rows = await api(PERPS ? 'perps' : 'stocks'); loaded = true; $('#stale').textContent = '';
    const want = picked?.symbol ?? new URLSearchParams(location.search).get('m');
    pick(rows.find((r) => r.symbol === want) ?? rows[0]);
  } catch (e) { $('#stale').textContent = loaded ? 'Prices are not updating right now.' : e.message; if (!loaded) $('#rows').replaceChildren(h('p', { class: 'empty' }, 'Markets could not be loaded. Retrying.')); }
  setTimeout(again, 6000);
}
const again = () => (document.hidden ? setTimeout(again, 2000) : load());

$('#find').addEventListener('input', renderTable);
$('#frames').append(...['15m', '1h', '4h', '1d'].map((k) => h('button', { 'aria-pressed': String(k === tf), onclick: (e) => { tf = k; for (const b of $('#frames').children) b.setAttribute('aria-pressed', String(b === e.currentTarget)); if (picked) loadChart(); } }, k)));
renderTable(); load();
if (!PERPS) api('markets').then((p) => { pools = p; if (picked) renderPicked(); }).catch(() => {});
setInterval(() => { if (picked && !document.hidden) loadChart(); }, 30000);
