import { createChart, CandlestickSeries, HistogramSeries } from './vendor/charts.js';
import { $, h, fill as put, api, logo, price, usd, big, pct, tone, ago, symbolOf } from './common.js';
import { wallet, onWallet, connect, disconnect, onChain, useChain, send, signOrder, walletError } from './wallet.js';
import { checkSwapStep, toRaw } from './guard.js';
import { session, dropSession, orderApi, openSession, confirmed, pause, fund as fundOrders } from './orders-client.js';

const EXPLORER = 'https://robinhoodchain.blockscout.com/tx/';
const TICK = 3000;

// ---------- state ----------
let pools = [], pool = null, tf = '15m', filter = 'all', tab = 'signed', trades = null, tradesError = '';
const names = JSON.parse(localStorage.getItem('span.names') ?? '{}'); // labels for pools that leave the busiest list
const spots = {};
const form = { side: 'buy', type: 'market', amount: '', trigger: '', slices: '10', minutes: '30', cap: '10', slip: '1', floor: '10', days: '7' };
const TYPES = { market: 'Market', limit: 'Limit', twap: 'TWAP' };
let trading = null; // whether the server has real trading on; null until it answers
const direct = () => pool?.version === 'v4'; // a plain Uniswap pool: stocks and USDG, market orders only
const USDG_POOL = '0x24107d152f14a76d292123265ae3f3c71f863fc2f4ef7ba49d64e78d28ea379e';
const spot = () => spots[pool?.id] ?? pool?.priceUsd ?? 0;
const labelOf = (id) => names[id] ?? `${id.slice(0, 6)}…`;

// ---------- pool list ----------
function renderPools() {
  const q = $('#search').value.trim().toLowerCase();
  const shown = pools.filter((p) => (filter === 'all' || p.version === filter)
    && (!q || [p.token.symbol, p.token.name, p.token.address, p.id].some((x) => (x ?? '').toLowerCase().includes(q))));
  const box = $('#pools'), top = box.scrollTop;
  box.replaceChildren(...(shown.length ? shown.map((p) => h('button', { class: 'pool', 'aria-current': p.id === pool?.id ? 'true' : null, onclick: () => select(p) },
    logo(p.token, 30),
    h('span', { style: 'min-width:0' }, h('b', {}, p.token.symbol), h('small', {}, `${p.version} / ${symbolOf(p.quote)} · ${ago(p.createdAt)}`)),
    h('span', { class: 'r' }, h('span', { class: 'num' }, price(spots[p.id] ?? p.priceUsd)), h('span', { class: `num ${tone(p.change24h)}` }, pct(p.change24h))),
  )) : [h('p', { class: 'empty' }, pools.length ? 'No pool matches. The list covers the busiest Pons pools. Paste a token address to open any other.' : 'Loading pools…')]));
  box.scrollTop = top;
}
let sought = '';
$('#search').addEventListener('input', async () => {
  renderPools();
  const q = $('#search').value.trim().toLowerCase(); sought = q;
  if (!/^0x([0-9a-f]{40}|[0-9a-f]{64})$/.test(q) || pools.some((p) => [p.id, p.token.address.toLowerCase()].includes(q))) return;
  $('#pools').replaceChildren(h('p', { class: 'empty' }, 'Looking it up on chain…'));
  const p = await findPool(q);
  if (sought !== q) return;
  if (p) { pools.push(p); renderPools(); select(p); } else $('#pools').replaceChildren(h('p', { class: 'empty' }, 'That is not a Pons token or listed stock with an open pool.'));
});
$('#versions').addEventListener('click', (e) => { if (!e.target.dataset.v) return; filter = e.target.dataset.v; press($('#versions'), 'v', filter); renderPools(); });
const press = (box, key, val) => box.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset[key] === val));

function renderHead() {
  const stat = (k, v, c = '') => h('div', { class: 'stat' }, h('small', {}, k), h('span', { class: c }, v));
  put($('#head'),
    h('div', { class: 'who' }, logo(pool.token, 38), h('div', {}, h('h1', {}, pool.token.symbol, h('span', { class: 'dim' }, ` / ${symbolOf(pool.quote)}`)), h('small', {}, `${pool.token.name} · ${direct() ? 'Uniswap v4' : `Pons ${pool.version}`}`))),
    h('div', { class: 'live', id: 'live' }, price(spot())),
    pool.change24h != null && stat('24h', pct(pool.change24h), tone(pool.change24h)), pool.volume24h != null && stat('Volume 24h', `$${big(pool.volume24h)}`), pool.fdv != null && stat('FDV', `$${big(pool.fdv)}`),
    pool.liquidity != null && stat('Liquidity', `$${big(pool.liquidity)}`),
    h('button', { class: 'btn small listbtn', onclick: () => $('#list').classList.toggle('open') }, 'Pools'),
  );
}

// ---------- chart ----------
const chart = createChart($('#chart'), {
  autoSize: true, layout: { background: { color: 'transparent' }, textColor: '#7f8a9d', fontFamily: '"IBM Plex Mono", monospace', fontSize: 11 },
  grid: { vertLines: { color: '#191e29' }, horzLines: { color: '#191e29' } }, rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, timeVisible: true },
  crosshair: { mode: 0, vertLine: { color: '#3a4458', labelBackgroundColor: '#1e2430' }, horzLine: { color: '#3a4458', labelBackgroundColor: '#1e2430' } },
});
const bars = chart.addSeries(CandlestickSeries, { upColor: '#5b9dff', borderUpColor: '#5b9dff', wickUpColor: '#5b9dff', downColor: '#10131a', borderDownColor: '#f08a72', wickDownColor: '#f08a72', priceFormat: { type: 'custom', formatter: price, minMove: 1e-14 } });
const vols = chart.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
chart.priceScale('vol').applyOptions({ scaleMargins: { top: .84, bottom: 0 } });
const SECONDS = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
let lastBar = null, chartKey = '', lines = [];

async function loadCandles(fresh) {
  const key = `${pool.id}:${tf}`;
  if (fresh) { chartKey = ''; lastBar = null; bars.setData([]); vols.setData([]); $('#note').textContent = 'Loading candles…'; }
  try {
    const data = await api(`candles?pool=${pool.id}&tf=${tf}`);
    if (key !== `${pool.id}:${tf}`) return;
    $('#note').textContent = data.length ? '' : 'No trades in this timeframe yet.';
    bars.setData(data);
    vols.setData(data.map((c) => ({ time: c.time, value: c.volume, color: c.close >= c.open ? '#5b9dff40' : '#f08a7240' })));
    lastBar = data.at(-1) ?? null; chartKey = key;
    if (fresh) { chart.priceScale('right').applyOptions({ autoScale: true }); chart.timeScale().setVisibleLogicalRange({ from: Math.max(-20, data.length - 110), to: data.length + 6 }); }
    pushLive(); syncLines();
  } catch (e) { if (fresh && key === `${pool.id}:${tf}`) $('#note').textContent = /\(404\)/.test(e.message) ? 'No chart yet. A new token gets one once its trades are indexed.' : `${e.message} Candles retry on their own.`; }
}
function pushLive() {
  const px = spots[pool.id];
  if (!px || !lastBar || chartKey !== `${pool.id}:${tf}`) return;
  const time = Math.floor(Date.now() / 1000 / SECONDS[tf]) * SECONDS[tf];
  lastBar = time > lastBar.time ? { time, open: lastBar.close, high: Math.max(lastBar.close, px), low: Math.min(lastBar.close, px), close: px }
    : { ...lastBar, high: Math.max(lastBar.high, px), low: Math.min(lastBar.low, px), close: px };
  bars.update(lastBar);
}
function syncLines() {
  lines.forEach((l) => bars.removePriceLine(l));
  lines = [];
  if (pool) lines.push(...signed.filter((o) => o.status === 'open' && o.pool === pool.id && o.limitUsd).map((o) =>
    bars.createPriceLine({ price: o.limitUsd, color: o.side === 'buy' ? '#5b9dff' : '#f08a72', lineStyle: 0, lineWidth: 1, axisLabelVisible: true, title: o.type === 'twap' ? 'TWAP floor' : 'Limit' })));
}
$('#frames').append(...Object.keys(SECONDS).map((k) => h('button', { 'data-tf': k, 'aria-pressed': String(k === tf), onclick: () => { tf = k; press($('#frames'), 'tf', k); if (pool) loadCandles(true); } }, k)));

// ---------- bottom panel ----------
const TABS = { signed: 'Orders', swaps: 'Swaps', trades: 'Pool trades' };
const table = (head, rows, empty) => (rows.length ? h('table', {}, h('thead', {}, h('tr', {}, head.map((x) => h('th', {}, x)))), h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => (c instanceof Node && c.tagName === 'TD' ? c : h('td', {}, c))))))) : h('p', { class: 'empty' }, empty));
const td = (c, t) => h('td', { class: c }, t);
const poolLink = (id) => h('button', { onclick: () => selectId(id) }, labelOf(id));

function renderPanel() {
  const counts = { signed: signed.filter((o) => o.status === 'open').length };
  $('#tabs').replaceChildren(...Object.entries(TABS).map(([k, v]) => h('button', { role: 'tab', 'aria-selected': String(tab === k), onclick: () => { tab = k; renderPanel(); } }, counts[k] ? `${v} (${counts[k]})` : v)));
  const box = $('#panel'), top = box.scrollTop;
  let view;
  if (tab === 'signed') view = signedView();
  if (tab === 'swaps') view = table(['Time', 'Token', 'Side', 'Spent', 'Received', 'Status', 'Tx'], swaps.map((s) => [new Date(s.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short', hour12: false }), poolLink(s.pool), td(s.side === 'buy' ? 'up' : 'down', s.side), `${amt(s.spent)} ${s.spentSym}`, `${s.exact ? '' : '≈ '}${s.status === 'failed' ? '0' : amt(s.got)} ${s.gotSym}`, { pending: 'Pending', success: 'Confirmed', failed: 'Failed' }[s.status], h('a', { href: EXPLORER + s.hash, target: '_blank', rel: 'noopener' }, `${s.hash.slice(0, 8)}…`)]), 'No swaps yet. Market orders you send show up here.');
  if (tab === 'trades') view = trades?.length ? table(['Time', 'Side', 'Value', 'Amount', 'Price', 'Tx'], trades.map((t) => [`${ago(t.time)} ago`, td(t.side === 'buy' ? 'up' : 'down', t.side), usd(t.usd), big(t.amount), price(t.price), h('a', { href: EXPLORER + t.tx, target: '_blank', rel: 'noopener' }, `${t.tx.slice(0, 8)}…`)]), '') : h('p', { class: 'empty' }, tradesError || (trades ? 'No recent trades in this pool.' : 'Loading trades…'));
  box.replaceChildren(view); box.scrollTop = top;
}
async function loadTrades() {
  const id = pool.id;
  try { const t = await api(`trades?pool=${id}`); if (id !== pool.id) return; trades = t; tradesError = ''; } catch (e) { if (id !== pool.id) return; tradesError = trades ? '' : e.message; }
  if (tab === 'trades') renderPanel();
}

// ---------- ticket ----------
// A new quote only clears the message an earlier quote left, never a failed order's.
let quoteFailed = false;
function quoteNote(error) { if (error) say(error, true); else if (quoteFailed) say(''); quoteFailed = Boolean(error); }
let quoteSeq = 0, quoteTimer, busy = false;
const say = (t, bad) => { const m = $('#msg'); if (m) { m.textContent = t; m.className = `msg ${bad ? 'bad' : ''}`; } };
function input(key, label, unit, extra) {
  return h('div', {}, h('label', { class: 'lab', for: `f-${key}` }, label, extra), h('div', { class: 'inp' },
    h('input', { class: 'field', id: `f-${key}`, inputmode: 'decimal', autocomplete: 'off', placeholder: '0', value: form[key], oninput: (e) => { form[key] = e.target.value; hint(); queueQuote(); } }), h('span', {}, unit)));
}
const setField = (key, v) => { form[key] = v; $(`#f-${key}`).value = v; hint(); queueQuote(); };
const plain = (n) => (n >= 1 ? String(+n.toFixed(4)) : n > 0 ? n.toFixed(Math.min(18, Math.ceil(-Math.log10(n)) + 4)).replace(/0+$/, '') : '');

function hint() {
  const d = $('#dist'); if (!d) return;
  d.textContent = +form.trigger > 0 && spot() ? `${pct((form.trigger / spot() - 1) * 100)} from now` : `now ${price(spot())}`;
}
function queueQuote() { clearTimeout(quoteTimer); quoteTimer = setTimeout(refreshLiveQuote, 350); }
$('#ticket').addEventListener('submit', (e) => { e.preventDefault(); if (!busy && pool && trading) liveSubmit(); });
function remember(p) { names[p.id] = p.token.symbol; localStorage.setItem('span.names', JSON.stringify(names)); }
// ---------- market swaps ----------
const SWAPS = 'ponspan.swaps.v1', GAS_RESERVE = 300000000000000n; // 0.0003 ETH kept back for gas
let swaps = JSON.parse(localStorage.getItem(SWAPS) ?? '[]'), held = null;
const amt = (n) => (n == null ? '–' : n >= 10000 ? big(n) : String(+n.toPrecision(5)));
const saveSwap = (s) => { swaps = [s, ...JSON.parse(localStorage.getItem(SWAPS) ?? '[]').filter((x) => x.hash !== s.hash)].sort((a, b) => b.at - a.at).slice(0, 100); localStorage.setItem(SWAPS, JSON.stringify(swaps)); renderPanel(); };
const legNames = () => { const t = [pool.token.symbol, symbolOfPool()]; return form.side === 'buy' ? [t[1], t[0]] : t; };
const symbolOfPool = () => (held && !held.quoteNative ? pool.quote.symbol : symbolOf(pool.quote));
function units(raw, dec) { const s = String(raw).padStart(dec + 1, '0'); return `${s.slice(0, -dec)}.${s.slice(-dec)}`.replace(/\.?0+$/, ''); }

function spendable() {
  if (!held) return null;
  if (form.side === 'sell') return [BigInt(held.token), held.tokenDecimals];
  const q = BigInt(held.quote);
  return [held.quoteNative ? (q > GAS_RESERVE ? q - GAS_RESERVE : 0n) : q, held.quoteDecimals];
}
/** Trading needs a wallet that is on Robinhood Chain. Until then the ticket only offers that step. */
function renderGate() {
  const off = trading === false, wrong = wallet.account && !onChain();
  put($('#ticket'), h('div', { class: 'gate' },
    h('h2', {}, off ? 'Trading is paused' : wrong ? 'Switch to Robinhood Chain' : 'Connect to trade'),
    h('p', { class: 'dim' }, off ? 'Orders are turned off on this site for now. Prices and charts keep running.'
      : wrong ? 'Your wallet is on another network. Pons tokens trade on Robinhood Chain, id 4663.'
        : 'Trades use real funds from your own wallet on Robinhood Chain. Ponspan never holds them.'),
    !off && h('button', { class: 'go', type: 'button', id: 'go', disabled: trading === null, onclick: openWallet }, wrong ? 'Switch network' : 'Connect wallet'),
    h('p', { class: 'msg', id: 'msg', role: 'status' })));
}
async function openWallet() {
  if (busy) return;
  busy = true; $('#go').disabled = true;
  try { if (wallet.account || await connect()) await useChain(); } catch (e) { busy = false; renderTicket(); say(walletError(e), true); return; }
  busy = false; renderTicket(); loadBalances(); loadSigned();
}
function renderTicket() {
  if (!trading || !wallet.account || !onChain()) return renderGate();
  const sell = form.side === 'sell', type = form.type, [spendSym] = legNames();
  put($('#ticket'),
    h('div', { class: 'sides' }, ['buy', 'sell'].map((s) => h('button', { type: 'button', 'data-side': s, 'aria-pressed': String(s === form.side), onclick: () => { if (busy) return; form.side = s; form.amount = ''; form.trigger = ''; renderTicket(); } }, s === 'buy' ? 'Buy' : 'Sell'))),
    terms?.enabled && !direct() && h('div', { class: 'seg' }, ['market', 'limit', 'twap'].map((k) => h('button', { type: 'button', 'aria-pressed': String(k === type), onclick: () => { if (busy) return; form.type = k; form.trigger = ''; renderTicket(); } }, TYPES[k]))),
    h('div', {}, input('amount', sell ? 'Sell' : 'Spend', spendSym, h('span', { class: 'mono', id: 'bal' })),
      h('div', { class: 'chips' }, [25, 50, 75, 100].map((p) => h('button', { type: 'button', onclick: () => { const b = spendable(); if (b) setField('amount', units(b[0] * BigInt(p) / 100n, b[1])); } }, `${p}%`)))),
    type === 'market' && h('div', { class: 'two' }, input('slip', 'Max slippage', '%'), input('cap', 'Max total cost', '%')),
    type === 'limit' && h('div', {}, input('trigger', 'Limit, with fees', 'USD', h('span', { class: 'mono', id: 'dist' })),
      h('div', { class: 'chips' }, (sell ? [5, 10, 25, 50] : [-5, -10, -25, -50]).map((p) => h('button', { type: 'button', onclick: () => setField('trigger', plain(spot() * (1 + p / 100))) }, `${p > 0 ? '+' : ''}${p}%`)))),
    type === 'limit' && h('div', {}, h('span', { class: 'lab' }, 'Stays open for'), h('div', { class: 'seg' }, [['1', '1 day'], ['7', '7 days'], ['30', '30 days'], ['90', '90 days']].map(([k, t]) => h('button', { type: 'button', 'data-days': k, 'aria-pressed': String(form.days === k), onclick: (e) => { form.days = k; press(e.target.parentElement, 'days', k); } }, t)))),
    type === 'twap' && h('div', { class: 'two' }, input('slices', 'Slices', ''), input('minutes', 'Over', 'min')),
    type === 'twap' && input('floor', 'Least you accept, below now', '%'),
    h('dl', { class: 'est', id: 'est' }),
    h('button', { class: 'go', 'data-side': form.side, id: 'go' }, type === 'market' ? `Review ${form.side}` : `Review ${type === 'twap' ? 'TWAP' : 'limit'} order`),
    h('p', { class: 'msg', id: 'msg', role: 'status' }),
    h('p', { class: 'dim', style: 'font-size:13px' }, liveHelp()));
  renderLiveBalance(); hint(); renderLiveQuote(null); queueQuote();
}
function liveHelp() {
  const real = 'Trades use real funds and cannot be undone. ';
  if (pool.stock) return ['Stock tokens follow a share price. They are not shares, and people in some countries, including the United States, may not trade them. ', needUsdg()];
  if (direct()) return real;
  if (form.type === 'market' && terms?.enabled) return [real, needUsdg()];
  if (!terms?.enabled) return `Trades use real funds. ${terms?.reason ?? ''}`;
  if (form.type === 'market') return 'Trades use real funds and cannot be undone.';
  return `${quoteErc20() ? '' : 'ETH orders use WETH, so sales pay out WETH. '}Your funds stay in your wallet until a fill. The order keeps running after you close this page.`;
}
const needUsdg = () => (pool.quote.symbol === 'USDG' && form.side === 'buy' ? h('a', { href: `/trade?pool=${USDG_POOL}`, style: 'text-decoration: underline' }, 'Get USDG with ETH') : null);
function renderLiveBalance() { const b = $('#bal'), s = spendable(); if (b) b.textContent = wallet.account ? (s ? `${amt(+units(...(form.side === 'buy' ? [BigInt(held.quote), s[1]] : s)))} held` : '…') : ''; }
function renderLiveQuote(q, error) {
  const row = (k, v, c) => h('div', {}, h('dt', {}, k), h('dd', { class: c }, v)), [, getSym] = legNames();
  if (form.type !== 'market') {
    $('#est')?.replaceChildren(
      row('The pool pays now', q ? `${amt(q.nowOut)} ${getSym}` : '–'), row('You get at least', q ? `${amt(q.minOut)} ${getSym}` : '–'),
      row(form.type === 'limit' ? 'Fills at or better than' : 'Never worse than', q ? price(q.limitUsd) : '–'), row('Keeper fee, included', q ? `${amt(q.fee)} ${symbolOfPool()}` : '–'));
    return quoteNote(error);
  }
  $('#est')?.replaceChildren(
    row('You get about', q ? `${amt(q.outNum)} ${getSym}` : '–'), row('At least', q ? `${amt(q.minOutNum)} ${getSym}` : '–'), row('Value', q ? usd(q.usd) : '–'),
    row('Total cost vs. spot', q ? `${q.costPct.toFixed(2)}%` : '–', q && q.costPct > +form.cap ? 'down' : ''), row(direct() ? 'Of which pool fee' : 'Of which Pons fees', q?.feePct != null ? `${q.feePct}%` : '–'));
  quoteNote(error);
}
const liveQuote = () => api(`swap/quote?${new URLSearchParams({ pool: pool.id, side: form.side, amount: form.amount.trim(), slippage: form.slip })}`);
async function refreshLiveQuote() {
  const n = ++quoteSeq;
  if (busy) return;
  if (!(+form.amount > 0) || (form.type === 'limit' && !(+form.trigger > 0))) return renderLiveQuote(null);
  try { const q = await (form.type === 'market' ? liveQuote() : draftOrder()); if (n === quoteSeq) renderLiveQuote(q); } catch (e) { if (n === quoteSeq) renderLiveQuote(null, e.message); }
}
async function loadBalances() {
  if (!pool || !wallet.account) { held = null; return; }
  const id = pool.id, who = wallet.account;
  try { const b = await api(`balances?pool=${id}&account=${who}`); if (id === pool.id && who === wallet.account) { held = b; renderLiveBalance(); } } catch { /* the next refresh retries */ }
}

/** Shows the exact terms. The minimum shown here is the one the contract enforces. */
function review(t) {
  return new Promise((done) => {
    const row = (k, v) => h('div', {}, h('dt', {}, k), h('dd', {}, v));
    const d = h('dialog', { class: 'sheet' }, h('h2', {}, `${t.side === 'buy' ? 'Buy' : 'Sell'} ${pool.token.symbol}`),
      h('dl', { class: 'est' }, row('You spend', `${t.amount} ${t.spentSym}`), row('You get about', `${amt(t.q.outNum)} ${t.gotSym}`), row('You get at least', `${amt(t.q.minOutNum)} ${t.gotSym}`),
        row('Value', usd(t.q.usd)), row('Total cost vs. spot', `${t.q.costPct.toFixed(2)}%`), row('Token', `${pool.token.address.slice(0, 8)}…${pool.token.address.slice(-6)}`), row('Wallet', `${t.account.slice(0, 6)}…${t.account.slice(-4)}`)),
      h('p', { class: 'dim' }, held?.quoteNative && t.side === 'buy' ? 'Your wallet asks for one signature. A confirmed swap cannot be undone.' : 'Your wallet may ask for up to two approvals, limited to this amount, before the swap. A confirmed swap cannot be undone.'),
      h('p', { class: 'dim' }, 'By continuing you accept the ', h('a', { href: '/terms', target: '_blank', style: 'text-decoration: underline' }, 'terms and risks'), '.'),
      h('button', { class: 'go', 'data-side': t.side, onclick: () => d.close('yes') }, 'Continue in wallet'), h('button', { class: 'textbtn', onclick: () => d.close('') }, 'Cancel'));
    d.addEventListener('close', () => { d.remove(); done(d.returnValue === 'yes'); });
    document.body.append(d); d.showModal();
  });
}
async function waitFor(hash, t) {
  for (let i = 0; i < 60; i++) {
    const r = await api(`swap/receipt?pool=${t.pool}&side=${t.side}&account=${t.account}&hash=${hash}`).catch(() => null);
    if (r && r.status !== 'pending') return r;
    await pause(2000);
  }
  return { status: 'pending' };
}
async function liveSubmit() {
  if (form.type !== 'market') return orderSubmit();
  busy = true;
  const lock = (on) => $('#ticket').querySelectorAll('button, input').forEach((b) => { b.disabled = on; });
  try {
    if (!(+form.amount > 0)) throw new Error('Enter an amount above zero.');
    if (!(+form.cap > 0)) throw new Error('Set a cost cap above zero.');
    lock(true); say('Getting a quote…');
    // Freeze what is being reviewed. If the pool changes while the quote loads, stop.
    const [spentSym, gotSym] = legNames(), account = wallet.account, id = pool.id, side = form.side, amount = form.amount.trim();
    const q = await liveQuote();
    if (pool.id !== id || form.side !== side || wallet.account !== account) throw new Error('The pool or wallet changed. Review the swap again.');
    if (q.costPct > +form.cap) throw new Error(`This would cost ${q.costPct.toFixed(2)}%, above your ${form.cap}% cap.`);
    const [spend, get] = side === 'buy' ? [pool.quote, pool.token] : [pool.token, pool.quote];
    const t = { pool: id, side, amount, account, spentSym, gotSym, q };
    const agreed = { spend: spend.address, get: get.address, amountIn: toRaw(amount, spend.decimals), minOut: BigInt(q.minOut) };
    // What the review shows has to be what the contract will enforce.
    if (BigInt(q.amountIn) !== agreed.amountIn || Math.abs(+units(q.minOut, get.decimals) / q.minOutNum - 1) > 1e-9) throw new Error('The quote does not add up. Nothing was sent.');
    if (!await review(t)) { say('Cancelled. Nothing was sent.'); return; }
    await useChain();
    const seen = new Set();
    for (;;) {
      say('Checking the next step on chain…');
      const step = await api(`swap/step?${new URLSearchParams({ pool: t.pool, side: t.side, account, amountIn: q.amountIn, minOut: q.minOut })}`);
      checkSwapStep(step, agreed);
      if (seen.has(step.kind)) throw new Error('The approval in your wallet was lower than this amount. Nothing was swapped.');
      seen.add(step.kind);
      say({ approve: 'Approve the token in your wallet…', permit: 'Allow the router to spend this amount…', swap: 'Confirm the swap in your wallet…' }[step.kind]);
      const hash = await send(step.tx, account);
      const entry = { hash, pool: t.pool, side: t.side, account, spent: q.inNum, spentSym, got: q.outNum, gotSym, status: 'pending', at: Date.now() };
      if (step.kind === 'swap') { saveSwap(entry); tab = 'swaps'; renderPanel(); }
      say('Sent. Waiting for confirmation…');
      const r = await waitFor(hash, t);
      if (step.kind === 'swap') {
        saveSwap({ ...entry, status: r.status, ...(r.received ? { got: r.received, exact: true } : {}) });
        form.amount = ''; if ($('#f-amount')) $('#f-amount').value = '';
        if (r.status === 'failed') throw new Error('The swap failed on chain. Only gas was spent.');
        say(r.status === 'success' ? `Swapped ${amt(q.inNum)} ${spentSym} for ${r.received ? '' : 'about '}${amt(r.received ?? q.outNum)} ${gotSym}.` : 'Still pending. Check the transaction before you try again.');
        return;
      }
      if (r.status !== 'success') throw new Error(r.status === 'failed' ? 'The approval failed on chain. Nothing was swapped.' : 'The approval is still pending. Nothing was swapped.');
    }
  } catch (e) { say(walletError(e), true); } finally { busy = false; lock(false); loadBalances(); }
}
// ---------- signed limit and TWAP orders ----------
// The wallet signs, the keeper fills. The list below always comes from the keeper.
let terms = null, signed = [], signedError = '', spareWeth = 0;
const quoteErc20 = () => symbolOf(pool.quote) !== 'ETH';
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const day = (t) => new Date(t * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short', hour12: false });
const signedIn = (account) => !terms?.signIn || Boolean(session(account));
const signIn = async (account) => { if (!signedIn(account)) await openSession(account, say); };
async function loadTerms() {
  const before = terms?.enabled;
  try { terms = await api('orders/info'); } catch { return; }
  if (!terms.enabled && form.type !== 'market') form.type = 'market';
  if (before !== terms.enabled && pool && !busy) renderTicket();
  if (tab === 'signed') renderPanel();
}
const draftOrder = (account) => api(`orders/draft?${new URLSearchParams({ pool: pool.id, side: form.side, type: form.type, amount: form.amount.trim(), price: form.trigger || 0, floor: form.floor, slices: form.slices, minutes: form.minutes, days: form.days, ...(account ? { account } : {}) })}`);
async function loadSigned() {
  const who = wallet.account;
  if (!who || !terms?.enabled || !signedIn(who)) { if (signed.length) { signed = []; renderPanel(); syncLines(); } return; }
  try {
    const [rows, weth] = await Promise.all([orderApi(`orders?account=${who}`, who), orderApi(`orders/weth?account=${who}`, who)]);
    if (who !== wallet.account) return;
    signed = rows; spareWeth = +weth.spare; signedError = '';
  } catch (e) {
    if (who !== wallet.account) return;
    if (e.status === 401) { dropSession(who); signed = []; } else signedError = e.message;
  }
  renderPanel(); syncLines();
}
const every = (s) => (s % 3600 === 0 ? `${s / 3600} h` : s >= 60 ? `${+(s / 60).toFixed(1)} min` : `${s} s`);
function signedView() {
  if (!wallet.account) return h('p', { class: 'empty' }, 'Connect a wallet to see its orders.');
  if (!terms?.enabled) return h('p', { class: 'empty' }, terms?.reason ?? 'Loading orders…');
  if (!signedIn(wallet.account)) return h('p', { class: 'empty' }, 'Orders are only shown to the wallet that placed them. ', h('button', { class: 'textbtn', onclick: showOrders }, 'Sign in to see yours'));
  const state = (o) => (o.status !== 'open' ? { filled: 'Filled', cancelled: 'Cancelled', expired: 'Expired', stopped: 'Stopped' }[o.status] : o.note ?? 'Watching');
  const act = (o) => o.status === 'open' && h('span', {}, /approval/.test(o.note ?? '') && h('button', { class: 'textbtn', onclick: () => fixFunding(o) }, 'Fix'), ' ', h('button', { class: 'textbtn', onclick: () => cancelSigned(o) }, 'Cancel'));
  const syms = (o) => { const q = symbolOf(pools.find((p) => p.id === o.pool)?.quote ?? { symbol: '' }), t = o.symbol ?? ''; return o.side === 'buy' ? [q, t] : [t, q]; };
  const view = table(['Token', 'Order', 'Size', 'Price limit', 'Filled', 'Status', '', 'Received', 'Last fill'], signed.map((o) => {
    const [a, b] = syms(o), last = o.fills.at(-1);
    return [poolLink(o.pool), td(o.side === 'buy' ? 'up' : 'down', `${TYPES[o.type]} ${o.side}`), `${amt(o.amount)} ${a}`, price(o.limitUsd), `${o.filled} of ${o.slices}`, h('span', { title: `Open until ${day(o.deadline)}` }, state(o)), act(o) || '',
      o.got ? `${amt(o.got)} ${b}` : '–', last ? h('a', { href: EXPLORER + last.tx, target: '_blank', rel: 'noopener' }, `${last.tx.slice(0, 8)}…`) : '–'];
  }), 'No orders yet. Pick Limit or TWAP on the ticket to place one.');
  return h('div', {}, signedError && h('p', { class: 'empty down' }, signedError), view,
    spareWeth > 0 && h('p', { class: 'empty', style: 'padding-top:14px' }, `${amt(spareWeth)} WETH is not used by any order. `, h('button', { class: 'textbtn', onclick: unwrap }, 'Turn it into ETH')));
}

/** Same terms the wallet is asked to sign, in plain words. */
function reviewOrder(t, d) {
  return new Promise((done) => {
    const row = (k, v) => h('div', {}, h('dt', {}, k), h('dd', {}, v)), twap = d.slices > 1;
    const box = h('dialog', { class: 'sheet' }, h('h2', {}, `${twap ? 'TWAP' : 'Limit'} ${t.side} ${t.symbol}`),
      h('dl', { class: 'est' }, row('You spend', `${t.amount} ${t.spentSym}`), row('You get at least', `${amt(d.minOut)} ${t.gotSym}`), row('The pool pays now', `${amt(d.nowOut)} ${t.gotSym}`), row(twap ? 'Never worse than' : 'Limit price', price(d.limitUsd)),
        twap && row('Schedule', `${d.slices} fills, ${every(d.interval)} apart`), row('Open until', day(d.deadline)), row('Keeper fee, included', `${amt(d.fee)} ${t.quoteSym}`), row('Token', `${t.token.slice(0, 8)}…${t.token.slice(-6)}`), row('Wallet', short(t.account))),
      h('p', { class: 'dim' }, `The limit is fixed in ${t.quoteSym}, so its dollar value moves with ${t.quoteSym}. You sign the order itself without gas; your wallet may first ask for up to ${t.wraps ? 'three' : 'two'} transactions to ${t.wraps ? 'wrap ETH and approve' : 'approve'} this amount.`),
      h('p', { class: 'dim' }, 'By continuing you accept the ', h('a', { href: '/terms', target: '_blank', style: 'text-decoration: underline' }, 'terms and risks'), '.'),
      h('button', { class: 'go', 'data-side': t.side, onclick: () => box.close('yes') }, 'Continue in wallet'), h('button', { class: 'textbtn', onclick: () => box.close('') }, 'Cancel'));
    box.addEventListener('close', () => { box.remove(); done(box.returnValue === 'yes'); });
    document.body.append(box); box.showModal();
  });
}
const fund = (account, token, params) => fundOrders({ account, token, params, contract: terms.contract, say });
/** Runs one wallet action at a time and reports how it ended. */
async function act(fn) {
  if (busy) return;
  busy = true;
  const lock = (on) => $('#ticket').querySelectorAll('button, input').forEach((b) => { b.disabled = on; });
  lock(true);
  try { say(await fn()); } catch (e) { say(walletError(e), true); } finally { busy = false; lock(false); loadBalances(); loadSigned(); }
}
const orderSubmit = () => act(async () => {
  if (!(+form.amount > 0)) throw new Error('Enter an amount above zero.');
  if (form.type === 'limit' && !(+form.trigger > 0)) throw new Error('Enter a limit price.');
  say('Preparing the order…');
  const [spentSym, gotSym] = legNames(), account = wallet.account, id = pool.id;
  const t = { side: form.side, amount: form.amount.trim(), account, spentSym, gotSym, symbol: pool.token.symbol, token: pool.token.address, quoteSym: symbolOfPool(), wraps: form.side === 'buy' && !quoteErc20() };
  const d = await draftOrder(account);
  if (pool.id !== id || wallet.account !== account) throw new Error('The pool or wallet changed. Review the order again.');
  if (!await reviewOrder(t, d)) return 'Cancelled. Nothing was signed.';
  await useChain();
  await signIn(account);
  await fund(account, d.input, { token: d.input, amountIn: d.amountIn, deadline: d.deadline });
  say('Sign the order in your wallet…');
  const signature = await signOrder(d.typed, account);
  say('Handing the order to the keeper…');
  await api('orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order: d.order, signature }) });
  form.amount = ''; if ($('#f-amount')) $('#f-amount').value = '';
  tab = 'signed';
  return 'Order placed. It keeps running after you close this page.';
});
const cancelSigned = (o) => act(async () => {
  const account = wallet.account;
  say('Confirm the cancellation in your wallet…');
  const { tx } = await orderApi(`orders/cancel?account=${account}&hash=${o.hash}`, account);
  const hash = await send(tx, account);
  say('Sent. The order can still fill until this confirms…');
  await confirmed(hash, 'The cancellation');
  await pause(3500); // the keeper reads the change on its next pass
  return 'Order cancelled.';
});
const showOrders = () => act(async () => { await signIn(wallet.account); return 'Signed in.'; });
const fixFunding = (o) => act(async () => { await fund(wallet.account, o.input, { hash: o.hash }); return 'Funding is in place. The keeper tries again shortly.'; });
const unwrap = () => act(async () => {
  const account = wallet.account, { tx } = await orderApi(`orders/weth?account=${account}`, account);
  if (!tx) return 'There is no spare WETH.';
  say('Confirm in your wallet…');
  await confirmed(await send(tx, account), 'Unwrapping');
  return 'Your WETH is ETH again.';
});

async function settlePending() {
  for (const s of swaps.filter((x) => x.status === 'pending')) {
    const r = await api(`swap/receipt?pool=${s.pool}&side=${s.side}&account=${s.account}&hash=${s.hash}`).catch(() => null);
    if (r && r.status !== 'pending') saveSwap({ ...s, status: r.status, ...(r.received ? { got: r.received, exact: true } : {}) });
  }
}
function renderWallet() { const b = $('#wallet'); b.textContent = wallet.account ? `${wallet.account.slice(0, 6)}…${wallet.account.slice(-4)}` : 'Connect wallet'; b.title = wallet.account ? 'Disconnect from this page' : ''; }
$('#wallet').addEventListener('click', async () => {
  if (busy) return;
  if (wallet.account) { if (confirm('Disconnect this wallet from Ponspan?')) disconnect(); return; }
  openWallet();
});
onWallet(() => { renderWallet(); held = null; if (pool && !busy) renderTicket(); loadBalances(); signed = []; loadSigned(); });

// ---------- live price ----------
async function tick() {
  const id = pool?.id;
  if (id && !document.hidden) try {
    const now = (await api(`prices?pools=${id}`))[id];
    if (now) { spots[id] = now.usd; if (pool.id === id) { $('#live').textContent = price(spot()); $('#live').classList.remove('dim'); pushLive(); hint(); } }
  } catch { $('#live')?.classList.add('dim'); }
  setTimeout(tick, TICK);
}

// ---------- boot ----------
function select(p) {
  pool = p; if (direct()) form.type = 'market'; spots[p.id] ??= p.priceUsd; trades = null; tradesError = ''; form.amount = ''; form.trigger = ''; held = null; remember(p);
  history.replaceState(null, '', `/trade?pool=${p.id}`); document.title = `${p.token.symbol} | Ponspan`;
  $('#list').classList.remove('open');
  renderPools(); renderHead(); renderTicket(); renderPanel(); syncLines(); loadCandles(true); loadTrades(); loadBalances();
}
/** Any Pons pool by id or token address. The list only holds the busiest ones. */
const findPool = (q) => (/^0x([0-9a-f]{40}|[0-9a-f]{64})$/.test(q) ? api(`pool?q=${q}`).catch(() => null) : null);
async function selectId(id) { const p = pools.find((x) => x.id === id) ?? await findPool(id); if (p) select(p); else say('That pool could not be loaded. Try again.', true); }
async function refreshPools() {
  try {
    pools = await api('markets');
    for (const p of pools) spots[p.id] = p.priceUsd;
    if (!pool) { const want = new URLSearchParams(location.search).get('pool')?.toLowerCase(); select(pools.find((p) => p.id === want) ?? (want && await findPool(want)) ?? pools.find((p) => p.liquidity > 50000) ?? pools[0]); }
    else { pool = pools.find((p) => p.id === pool.id) ?? pool; renderPools(); renderHead(); }
  } catch (e) { if (!pools.length) { $('#pools').replaceChildren(h('p', { class: 'empty' }, `${e.message} Retrying.`)); setTimeout(refreshPools, 6000); } }
}
async function loadLive() {
  try { trading = (await api('live')).enabled === true; } catch { setTimeout(loadLive, 5000); return; }
  $('#wallet').hidden = !trading;
  if (pool && !busy) renderTicket();
}
renderPanel(); renderWallet(); settlePending(); loadLive(); loadTerms().then(loadSigned);
setInterval(() => { if (!document.hidden && terms?.enabled) loadSigned(); }, 6000);
setInterval(() => { if (!document.hidden && !terms?.enabled) loadTerms().then(loadSigned); }, 30000);
refreshPools().then(tick);
setInterval(() => { if (!document.hidden) refreshPools(); }, 60000);
setInterval(() => { if (pool && !document.hidden) { loadCandles(false); loadTrades(); loadBalances(); settlePending(); } }, 45000);
