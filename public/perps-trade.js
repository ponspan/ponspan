// The trading side of the perpetuals page: margin, one ticket, positions and open orders.
import { $, h, fill, api, price, usd, big, tone } from './common.js';
import { wallet, onWallet, connect, onChain, useChain, send, signText, walletError } from './wallet.js';
import { checkSwapStep, encodeApprove, encodeDeposit, LIGHTER, toRaw, USDG } from './guard.js';
import { createClient, loadSigner, plan, fromUnits, MAINNET, TESTNET } from './perps-client.js';

const lighter = createClient('fork' in document.documentElement.dataset ? TESTNET : MAINNET); // the local test copy uses play money
const ETH = '0x0000000000000000000000000000000000000000', KEY = 'ponspan.perps.', GAS_RESERVE = 3n * 10n ** 14n;
const box = $('#ticket'), panel = $('#account'), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const form = { side: 'long', type: 'market', size: '', price: '', slip: '0.5', lev: 2, fund: '', funding: false };
let row = null, m = null, region = null, index, data = null, orders = [], funds = null, busy = false, note = ['', false], tried = '';

const say = (text, bad = false) => { note = [text, bad]; const el = $('#perpMsg'); if (el) { fill(el, text); el.className = `msg ${bad ? 'bad' : ''}`; } };
const stat = (k, v, c) => h('div', {}, h('dt', {}, k), h('dd', { class: c }, v));
const text = (n) => String(+(+n).toPrecision(6));
const saved = (a) => { try { return JSON.parse(sessionStorage.getItem(KEY + a.toLowerCase())); } catch { return null; } };
const open = () => Boolean(lighter.session) && lighter.session.l1 === wallet.account;
const step = 1000;

/** Runs one user action at a time. Every failure ends as a line under the ticket. */
async function run(fn) {
  if (busy) return;
  busy = true; for (const e of document.querySelectorAll('#ticket button, #ticket input, #account button')) e.disabled = true;
  try { await fn(); } catch (e) { say(walletError(e), true); } finally { busy = false; await refresh(); render(); }
}
function confirmSheet(title, rows, notes, go, side) {
  return new Promise((done) => {
    const d = h('dialog', { class: 'sheet' }, h('h2', {}, title), h('dl', { class: 'est' }, rows.map(([k, v]) => stat(k, v))), notes.map((n) => h('p', { class: 'dim' }, n)),
      h('p', { class: 'dim' }, 'By continuing you accept the ', h('a', { href: '/terms', target: '_blank', style: 'text-decoration: underline' }, 'terms and risks'), '.'),
      h('button', { class: 'go', 'data-side': side, onclick: () => d.close('yes') }, go), h('button', { class: 'textbtn', onclick: () => d.close('') }, 'Cancel'));
    d.addEventListener('close', () => { d.remove(); done(d.returnValue === 'yes'); });
    document.body.append(d); d.showModal();
  });
}

// ---------- funding ----------
async function mined(hash) {
  for (let i = 0; i < 60; i++) { const r = await api(`receipt?hash=${hash}`).catch(() => null); if (r?.status === 'success') return; if (r?.status === 'failed') throw new Error('That transaction failed on chain. Only gas was spent.'); await sleep(2000); }
  throw new Error('Still pending. Check your wallet before you try again.');
}
/** Swaps ETH for USDG in Uniswap's own pool, with the same check as every other swap here. */
async function getUsdg() {
  const account = wallet.account, amount = form.fund.trim(), { pool } = funds;
  if (!(+amount > 0)) throw new Error('Enter how much ETH to swap.');
  say('Getting a quote…');
  const q = await api(`swap/quote?${new URLSearchParams({ pool, side: 'buy', amount, slippage: '0.5' })}`), terms = { spend: ETH, get: USDG, amountIn: toRaw(amount, 18), minOut: BigInt(q.minOut) };
  if (q.costPct > 3) throw new Error(`That swap would cost ${q.costPct.toFixed(1)}%. Try a smaller amount.`);
  if (!await confirmSheet('Get USDG', [['You spend', `${amount} ETH`], ['You get about', `${text(q.outNum)} USDG`], ['You get at least', `${fromUnits(q.minOut, 6)} USDG`]], ['USDG is a dollar token. Lighter uses it as margin. A confirmed swap cannot be undone.'], 'Continue in wallet')) return say('Cancelled. Nothing was sent.');
  const s = await api(`swap/step?${new URLSearchParams({ pool, side: 'buy', account, amountIn: String(terms.amountIn), minOut: q.minOut })}`);
  checkSwapStep(s, terms); if (s.kind !== 'swap') throw new Error('Unexpected step. Nothing was sent.');
  say('Confirm the swap in your wallet…'); const hash = await send(s.tx, account);
  say('Sent. Waiting for confirmation…'); await mined(hash); form.fund = ''; say('You now hold USDG. Next, deposit it as margin.');
}
async function deposit() {
  const account = wallet.account, amount = form.fund.trim(), raw = toRaw(amount || '0', 6);
  if (raw < 1_000_000n) throw new Error('The smallest deposit is 1 USDG.');
  if (raw > BigInt(funds.usdg)) throw new Error('That is more USDG than this wallet holds.');
  if (!await confirmSheet('Deposit margin', [['Amount', `${fromUnits(raw, 6)} USDG`], ['To', `Lighter, ${LIGHTER.slice(0, 8)}…${LIGHTER.slice(-6)}`], ['For', `${account.slice(0, 6)}…${account.slice(-4)}`]], ['The money moves to your own account on Lighter, a separate exchange. Withdraw it on Lighter with this same wallet.', 'Your wallet may ask for an approval of this amount first.'], 'Continue in wallet')) return say('Cancelled. Nothing was sent.');
  if (BigInt(funds.allowance) < raw) { say('Approve the USDG in your wallet…'); const a = await send({ to: USDG, value: '0x0', data: encodeApprove(LIGHTER, raw) }, account); say('Waiting for the approval…'); await mined(a); }
  say('Confirm the deposit in your wallet…'); const before = data?.collateral ?? 0, hash = await send({ to: LIGHTER, value: '0x0', data: encodeDeposit(account, raw) }, account);
  say('Sent. Waiting for confirmation…'); await mined(hash); form.fund = ''; form.funding = false; say('Deposited. Waiting for Lighter to credit it…');
  for (let i = 0; i < 40; i++) { await sleep(3000); index = await lighter.find(account).catch(() => index); if (index != null && (await lighter.account(index).catch(() => null))?.collateral > before) return say('Your margin is ready.'); }
  say('The deposit is confirmed on chain. Lighter has not credited it yet; this page keeps checking.');
}

// ---------- trading ----------
// 2.5 MB, loaded once and then kept by the browser. A dropped download is tried again.
let loaded = 0, onLoad = () => {};
async function download() {
  const res = await fetch('/vendor/lighter/signer.bin?v=1.0.17'); if (!res.ok) throw new Error();
  const parts = [], reader = res.body.getReader(); loaded = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); loaded += value.length; onLoad(Math.min(99, Math.round(loaded / 25600))); }
  return new Uint8Array(await new Response(new Blob(parts).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}
async function signer() {
  if (!globalThis.Go) await import('./vendor/lighter/go-runtime.js');
  await loadSigner(async () => {
    for (let i = 0; ; i++) { try { return await download(); } catch { if (i === 3) throw new Error('The trading signer could not be loaded. Check your connection and try again.'); await sleep(1000); } }
  });
}
async function start() {
  const account = wallet.account, slotKey = `${KEY}slot.${account.toLowerCase()}`, slot = Number(localStorage.getItem(slotKey)) || undefined;
  onLoad = (n) => say(`Loading the trading signer, ${n}%. Only needed once…`); onLoad(Math.min(99, Math.round(loaded / 25600)));
  try { await signer(); } finally { onLoad = () => {}; }
  say('Sign in your wallet to open trading. This costs nothing…');
  const s = await lighter.register(account, index, (t) => signText(t, account), slot);
  localStorage.setItem(slotKey, s.slot); sessionStorage.setItem(KEY + account.toLowerCase(), JSON.stringify(s));
  say('Trading is open in this tab.');
}
async function resume() {
  const s = wallet.account && saved(wallet.account);
  if (!s || open() || index == null) return;
  try { await signer(); await lighter.resume(s); } catch (e) { lighter.forget(); if (e.code !== 'network' && e.code !== 429) sessionStorage.removeItem(KEY + wallet.account.toLowerCase()); }
}
const best = () => row?.price ?? m?.mark;
const maxLev = () => Math.floor(10000 / m.minMargin);
function draft(book) {
  const px = form.type === 'limit' ? +form.price : +(form.side === 'long' ? book.ask : book.bid);
  if (!(+form.size > 0)) throw new Error('Enter a size in dollars.');
  if (!(px > 0)) throw new Error('Enter a limit price.');
  return plan(m, { side: form.side, type: form.type, size: (form.size / px).toFixed(Math.min(12, m.sizeDecimals + 2)), price: form.price, slippage: +form.slip }, book);
}
async function submit() {
  if (!m?.active) throw new Error('This market is closed right now.');
  if (m.reduceOnlyNow) throw new Error('Lighter only allows closing positions in this market right now.');
  say('Reading the order book…');
  const market = m, side = form.side, limit = form.type === 'limit', p = draft(await lighter.book(m.id)), lev = Math.min(form.lev, maxLev()), margin = Math.ceil(10000 / lev), need = p.value / lev;
  if (need > data.available) throw new Error(`This needs about ${usd(need)} of margin. You have ${usd(data.available)} free.`);
  if (limit && (side === 'long' ? +form.price > market.mark * 1.1 : +form.price < market.mark * 0.9)) throw new Error('That limit is more than 10% worse than the current price. Check it again.');
  if (!await confirmSheet(`${side === 'long' ? 'Long' : 'Short'} ${market.symbol}`, [['Size', `${p.size} ${market.symbol}, about ${usd(p.value)}`], [limit ? 'Limit price' : 'Worst price', price(p.worst)], ['Leverage', `${lev}x`], ['Margin, about', usd(need)], ['Stays open', limit ? 'Up to 28 days' : 'Fills now or not at all']],
    [`Cross margin: all the USDG in your Lighter account backs this position, and a move of roughly ${(100 / lev - market.maintenance / 100).toFixed(0)}% against the margin above is enough to lose it.`], `${side === 'long' ? 'Long' : 'Short'} ${market.symbol}`, side === 'long' ? 'buy' : 'sell')) return say('Cancelled. Nothing was sent.');
  if ((data.margins[market.id]?.fraction ?? market.defaultMargin) !== margin) { say(`Setting ${lev}x…`); await lighter.leverage(market.id, margin); }
  say('Sending the order to Lighter…');
  if (limit) { await lighter.order(p); say(`Limit order placed: ${p.size} ${market.symbol} at ${price(p.worst)}.`); } else report(await lighter.fill(p), market.symbol);
  form.size = '';
}
function report(r, symbol) {
  if (!r.filled) return say('Nothing was filled. The price moved past your limit, or the margin was too low.', true);
  say(r.filled < r.wanted * 0.999999 ? `Filled ${text(r.filled)} of ${text(r.wanted)} ${symbol}. The rest was cancelled.` : `Filled ${text(r.filled)} ${symbol}.`);
}
async function close(p) {
  const market = await lighter.market(p.market), book = await lighter.book(p.market), side = p.side === 'long' ? 'short' : 'long', order = plan(market, { side, type: 'market', size: p.size, slippage: 1, reduceOnly: true }, book);
  if (!await confirmSheet(`Close ${p.symbol}`, [['Size', `${p.size} ${p.symbol}, about ${usd(order.value)}`], ['Worst price', price(order.worst)], ['Open profit or loss', usd(p.pnl)]], ['Closes this position at the market price. It cannot open a new one.'], 'Close position', side === 'long' ? 'buy' : 'sell')) return say('Cancelled. Nothing was sent.');
  say('Closing…'); const r = await lighter.fill(order); if (r.filled) say(r.filled < r.wanted * 0.999999 ? `Closed ${text(r.filled)} of ${text(r.wanted)} ${p.symbol}. Close the rest again.` : `Closed ${p.symbol}.`); else say('Nothing was closed. The price moved too fast. Try again.', true);
}

// ---------- view ----------
function field(key, label, unit, extra) {
  return h('div', {}, h('label', { class: 'lab', for: `p-${key}` }, label, extra), h('div', { class: 'inp' }, h('input', { class: 'field', id: `p-${key}`, inputmode: 'decimal', autocomplete: 'off', placeholder: '0', value: form[key], oninput: (e) => { form[key] = e.target.value; estimate(); } }), h('span', {}, unit)));
}
const gate = (title, body, ...more) => h('div', { class: 'gate' }, h('h2', {}, title), h('p', { class: 'dim' }, body), ...more);
const msg = () => h('p', { class: `msg ${note[1] ? 'bad' : ''}`, id: 'perpMsg', role: 'status' }, note[0]);
const button = (label, fn, side) => h('button', { class: 'go', type: 'button', 'data-side': side, onclick: () => run(fn) }, label);
function fundView() {
  const usdg = BigInt(funds.usdg), eth = BigInt(funds.eth), spare = eth > GAS_RESERVE ? eth - GAS_RESERVE : 0n, swap = form.funding === 'swap' || (form.funding !== 'deposit' && usdg < 1_000_000n);
  const max = swap ? fromUnits(spare, 18) : fromUnits(usdg, 6);
  return [h('div', { class: 'seg' }, [['swap', 'Get USDG'], ['deposit', 'Deposit']].map(([k, t]) => h('button', { type: 'button', 'aria-pressed': String((k === 'swap') === swap), onclick: () => { form.funding = k; form.fund = ''; render(); } }, t))),
    field('fund', swap ? 'Spend' : 'Deposit', swap ? 'ETH' : 'USDG', h('button', { type: 'button', class: 'mono', onclick: () => { form.fund = max; $('#p-fund').value = max; } }, `${text(max)} held`)),
    button(swap ? 'Review swap' : 'Review deposit', swap ? getUsdg : deposit)];
}
function estimate() {
  const el = $('#perpEst'); if (!el || !m) return;
  const px = form.type === 'limit' && +form.price > 0 ? +form.price : best(), size = +form.size / px, lev = Math.min(form.lev, maxLev());
  fill(el, stat('Size', +form.size > 0 ? `${text(size)} ${m.symbol}` : '–'), stat('Margin, about', +form.size > 0 ? usd(form.size / lev) : '–'), stat('Free margin', usd(data.available)), stat('Lighter fee', m.takerFee ? `${m.takerFee}%` : 'None on standard accounts'));
}
function ticket() {
  const steps = [...new Set([1, 2, 5, 10, 20, maxLev()].filter((x) => x <= maxLev()))].slice(0, 6);
  const pressed = (on) => ({ type: 'button', 'aria-pressed': String(on) }), set = (k, v) => () => { form[k] = v; render(); };
  return [h('div', { class: 'sides' }, [['long', 'Long', 'buy'], ['short', 'Short', 'sell']].map(([k, t, s]) => h('button', { ...pressed(form.side === k), 'data-side': s, onclick: set('side', k) }, t))),
    h('div', { class: 'seg' }, [['market', 'Market'], ['limit', 'Limit']].map(([k, t]) => h('button', { ...pressed(form.type === k), onclick: set('type', k) }, t))),
    field('size', 'Size', 'USD', h('span', { class: 'mono' }, `from ${usd(Math.max(+m.minQuote, m.minBase * best()))}`)),
    form.type === 'limit' ? field('price', 'Limit price', 'USD', h('span', { class: 'mono' }, `now ${price(best())}`)) : field('slip', 'Max slippage', '%'),
    h('div', {}, h('span', { class: 'lab' }, 'Leverage, cross margin'), h('div', { class: 'seg' }, steps.map((x) => h('button', { ...pressed(Math.min(form.lev, maxLev()) === x), onclick: set('lev', x) }, `${x}x`)))),
    h('dl', { class: 'est', id: 'perpEst' }), button(`Review ${form.side}`, submit, form.side === 'long' ? 'buy' : 'sell')];
}
function render() {
  if (busy) return;
  const on = wallet.account; let view;
  if (region === false) view = [gate('Not available here', 'Lighter does not offer perpetual trading where you are. Prices keep running.')];
  else if (!on) view = [gate('Connect to trade', 'Trade from your own wallet. Your margin sits in your own account on Lighter, never with Ponspan.', button('Connect wallet', connect))];
  else if (!onChain()) view = [gate('Switch to Robinhood Chain', 'Your wallet is on another network.', button('Switch network', useChain))];
  else if (index === undefined || !funds) view = [h('p', { class: 'dim' }, 'Reading your account…')];
  else if (index === null || form.funding || !(data?.total > 0)) view = [gate('Add margin', 'Perpetuals need USDG on Lighter. The first deposit opens your account there. Start small.'), ...fundView(), data?.total > 0 && h('button', { class: 'textbtn', type: 'button', onclick: () => { form.funding = false; render(); } }, 'Back to trading')];
  else if (!open()) { signer().catch(() => {}); view = [gate('Open trading', 'Sign once to create a trading key for this tab. It can place and cancel orders. It cannot send your money to anyone else, and it is forgotten when you close the tab.', button('Sign and start', start))]; }
  else view = m && data ? ticket() : [h('p', { class: 'dim' }, 'Loading this market…')];
  fill(box, ...view, msg()); estimate(); renderAccount();
}
function renderAccount() {
  const show = open() || data?.total > 0; panel.hidden = !show; if (!show) return;
  const head = (list) => h('thead', {}, h('tr', {}, list.map((x) => h('th', {}, x)))), act = (label, fn) => h('button', { class: 'textbtn', type: 'button', onclick: () => run(fn) }, label), nameOf = (id) => names[id] ?? `#${id}`;
  fill(panel, h('div', { class: 'top' }, h('h2', {}, 'Your account'), h('span', { class: 'num' }, usd(data.total)), h('span', { class: 'dim' }, `${usd(data.available)} free`),
    h('button', { class: 'btn small', type: 'button', onclick: () => { form.funding = 'deposit'; render(); box.scrollIntoView({ block: 'nearest' }); } }, 'Add margin'), h('a', { class: 'btn small', href: 'https://robinhoodchain.lighter.xyz', target: '_blank', rel: 'noopener' }, 'Withdraw on Lighter')),
  h('div', { class: 'scroll' }, data.positions.length ? h('table', {}, head(['Position', 'Size', 'Entry', 'Profit or loss', 'Liquidation', '']), h('tbody', {}, data.positions.map((p) => h('tr', {}, h('td', {}, h('b', {}, p.symbol), ' ', h('span', { class: p.side === 'long' ? 'up' : 'down' }, p.side)), h('td', {}, `${p.size} (${usd(p.value)})`), h('td', {}, price(p.entry)), h('td', { class: tone(p.pnl) }, usd(p.pnl)), h('td', {}, p.liquidation > 0 ? price(p.liquidation) : '–'), h('td', {}, open() && act('Close', () => close(p))))))) : h('p', { class: 'empty' }, 'No open positions.')),
  open() && orders.length > 0 && h('div', { class: 'scroll' }, h('table', {}, head(['Open order', 'Left', 'Price', 'Until', '']), h('tbody', {}, orders.map((o) => h('tr', {}, h('td', {}, h('b', {}, nameOf(o.market)), ' ', h('span', { class: o.side === 'long' ? 'up' : 'down' }, o.side)), h('td', {}, o.left), h('td', {}, price(+o.price)), h('td', {}, new Date(o.expires).toLocaleDateString()), h('td', {}, act('Cancel', async () => { say('Cancelling…'); await lighter.cancel(o.market, o.id); say('Order cancelled.'); }))))))));
}

// ---------- data ----------
let names = {};
async function refresh() {
  const who = wallet.account; if (!who) return;
  try {
    const [w, i] = await Promise.all([api(`perps/wallet?account=${who}`), index ?? lighter.find(who)]);
    if (who !== wallet.account) return;
    funds = w; index = i; data = i == null ? null : await lighter.account(i);
    if (tried !== who) { tried = who; await resume(); }
    if (open()) orders = await lighter.orders(null);
  } catch (e) { if (!data) say(e.message, true); }
}
const typing = () => box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
async function loop() { if (!document.hidden && wallet.account && !busy) { await refresh(); if (!busy) typing() ? renderAccount() : render(); } setTimeout(loop, 10 * step); }
onWallet(async () => {
  if (lighter.session && lighter.session.l1 !== wallet.account) lighter.forget();
  if (busy) return;
  index = undefined; data = null; orders = []; funds = null; say(''); render(); await refresh(); render();
});
let marketSeq = 0;
/** Called by the board when another market is picked, and with fresh prices for the same one. */
export async function setMarket(r, all) {
  names = Object.fromEntries(all.map((x) => [x.id, x.symbol])); const same = row?.id === r.id; row = r; if (same) return;
  m = null; form.price = ''; const n = ++marketSeq; if (!busy) render();
  for (let i = 0; n === marketSeq && i < 5; i++) { try { const x = await lighter.market(r.id); if (n === marketSeq) { m = x; render(); } return; } catch { await sleep(4 * step); } }
}
lighter.allowed().then((ok) => { region = ok; render(); }).catch(() => {});
render(); refresh().then(render).then(() => setTimeout(loop, 10 * step));
