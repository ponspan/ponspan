// Walks one wallet through every order type with small amounts. The wallet still approves each step, but wrapping
// and approvals are asked for once per token, and the orders themselves are only signatures.
// Progress is saved, so a reload or a rejected request continues where it stopped and never repeats a sent step.
import { $, h, fill as put, api, symbolOf } from './common.js';
import { wallet, onWallet, connect, onChain, useChain, send, signOrder, walletError } from './wallet.js';
import { WETH, checkSwapStep, toRaw } from './guard.js';
import { session, orderApi, openSession, confirmed, fund, pause } from './orders-client.js';

const TX = 'https://robinhoodchain.blockscout.com/tx/';
const SIZE = { market: '0.001', limit: '0.001', far: '0.0008', twap: '0.0016' }; // ETH
const sum = (...keys) => keys.reduce((s, k) => s + toRaw(SIZE[k], 18), 0n);
const NEEDED = sum('market', 'limit', 'far', 'twap') + toRaw('0.0008', 18); // and gas
const units = (raw, d) => { const s = String(raw).padStart(d + 1, '0'); return `${s.slice(0, -d)}.${s.slice(-d)}`; };
const num = (n) => Number(n).toLocaleString('en-US', { maximumSignificantDigits: 5 });

const KEY = () => `ponspan.check.${location.host}.${wallet.account?.toLowerCase()}`;
let run = null, busy = false, contract = null;
const save = () => localStorage.setItem(KEY(), JSON.stringify(run));
const load = () => { try { run = wallet.account ? JSON.parse(localStorage.getItem(KEY())) : null; } catch { run = null; } };
const say = (text, bad = false) => { $('#msg').textContent = text; $('#msg').classList.toggle('bad', bad); };

/** An ETH pool deep enough that small trades cost little, taken from the busiest ones. */
async function pickPool() {
  const pools = (await api('markets')).filter((p) => p.quote.symbol === 'WETH' && ['v2', 'v3'].includes(p.version) && p.liquidity > 20000).sort((a, b) => b.liquidity - a.liquidity).slice(0, 8);
  const tried = await Promise.all(pools.map(async (p) => {
    try {
      const [q, b] = await Promise.all([api(`swap/quote?${new URLSearchParams({ pool: p.id, side: 'buy', amount: SIZE.market, slippage: 5 })}`), api(`balances?pool=${p.id}&account=${wallet.account}`)]);
      return b.quoteNative ? { p, cost: q.costPct } : null;
    } catch { return null; }
  }));
  const best = tried.filter((x) => x && x.cost < 6).sort((a, b) => a.cost - b.cost)[0];
  if (!best) throw new Error('No suitable ETH market answered. Try again in a moment.');
  const { id, token, quote } = best.p;
  return { id, token: token.address, symbol: token.symbol, decimals: token.decimals, quote: quote.address };
}
const balances = () => api(`balances?pool=${run.pool.id}&account=${wallet.account}`);

async function marketBuy(s) {
  const account = wallet.account, amountIn = toRaw(SIZE.market, 18);
  if (!s.tx) {
    const q = await api(`swap/quote?${new URLSearchParams({ pool: run.pool.id, side: 'buy', amount: SIZE.market, slippage: 3 })}`);
    if (q.costPct > 10) throw new Error(`This market now costs ${q.costPct.toFixed(1)}%. Nothing was sent.`);
    const step = await api(`swap/step?${new URLSearchParams({ pool: run.pool.id, side: 'buy', account, amountIn, minOut: q.minOut })}`);
    if (step.kind !== 'swap') throw new Error('This market needs an extra approval. Start over to pick another.');
    checkSwapStep(step, { spend: run.pool.quote, get: run.pool.token, amountIn, minOut: BigInt(q.minOut) });
    say(`Confirm the ${SIZE.market} ETH swap in your wallet…`);
    s.tx = await send(step.tx, account); save();
  }
  say('Sent. Waiting for confirmation…');
  try { await confirmed(s.tx, 'The swap'); } catch (e) { if (/failed/.test(e.message)) { s.tx = null; save(); } throw e; }
}

/** `edge` is how far the limit sits from what the pool pays now: 0.06 fills at once, -0.5 keeps waiting. */
async function place(s, { side, type, amount, edge }) {
  if (s.hash) return;
  const account = wallet.account, decimals = side === 'buy' ? 18 : run.pool.decimals;
  const ask = (price) => api(`orders/draft?${new URLSearchParams({ pool: run.pool.id, side, type, amount, price, floor: 20, slices: 2, minutes: 1, days: 1, account })}`);
  let d = await ask(1);
  if (type === 'limit') {
    const usd = d.limitUsd / d.limitQuote, now = side === 'buy' ? d.amount / d.nowOut : d.nowOut / d.amount;
    d = await ask(now * usd * (side === 'buy' ? 1 + edge : 1 - edge));
  }
  const m = d.typed.message;
  if (d.typed.domain.verifyingContract.toLowerCase() !== contract.toLowerCase() || m.maker.toLowerCase() !== account.toLowerCase() || BigInt(m.amountIn) !== toRaw(amount, decimals)) throw new Error('The order does not match this check. Nothing was signed.');
  say('Sign the order in your wallet. No gas…');
  const signature = await signOrder(d.typed, account);
  say('Handing the order to the keeper…');
  s.hash = (await api('orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order: d.order, signature }) })).hash; save();
}
const find = async (hash) => (await orderApi(`orders?account=${wallet.account}`, wallet.account)).find((o) => o.hash === hash);
async function until(ids, status, minutes) {
  for (const end = Date.now() + minutes * 60_000; ;) {
    const rows = await Promise.all(ids.map((id) => find(run.steps[id].hash))).catch(() => []);
    rows.forEach((o, i) => { if (o?.fills.length) run.steps[ids[i]].tx = o.fills.at(-1).tx; });
    save(); render();
    const dead = rows.find((o) => o && o.status !== status && o.status !== 'open');
    if (dead) throw new Error(`An order ended as ${dead.status}. ${dead.note ?? ''}`);
    if (rows.length && rows.every((o) => o?.status === status)) return;
    if (Date.now() > end) throw new Error(`Still waiting: ${rows.find((o) => o?.note)?.note ?? 'the keeper has not filled every order yet'}. Continue to keep waiting.`);
    say(`Waiting for the keeper. ${rows.reduce((n, o) => n + (o?.filled ?? 0), 0)} of ${rows.reduce((n, o) => n + (o?.slices ?? 0), 0)} fills done…`);
    await pause(3000);
  }
}
const deadline = () => Math.floor(Date.now() / 1000) + 3 * 86400;
const half = (part) => { const all = BigInt(run.bought), a = all / 2n; return units(part ? all - a : a, run.pool.decimals); };

const STEPS = [
  ['signin', 'Sign in', async () => { if (!session(wallet.account)) await openSession(wallet.account, say); }],
  ['market', 'Market buy', marketBuy],
  ['fund', 'Set aside ETH and approve it once', () => fund({ account: wallet.account, token: WETH, params: { token: WETH, amountIn: sum('limit', 'far', 'twap'), deadline: deadline() }, contract, say })],
  ['limit', 'Limit buy that fills now', (s) => place(s, { side: 'buy', type: 'limit', amount: SIZE.limit, edge: 0.06 })],
  ['far', 'Limit buy at half price, stays open', (s) => place(s, { side: 'buy', type: 'limit', amount: SIZE.far, edge: -0.5 })],
  ['twap', 'TWAP buy in 2 parts', (s) => place(s, { side: 'buy', type: 'twap', amount: SIZE.twap })],
  ['bought', 'Keeper fills the buys', () => until(['limit', 'twap'], 'filled', 6)],
  ['cancel', 'Cancel the open order', async (s) => {
    if ((await find(run.steps.far.hash))?.status !== 'open') { if (s.tx) return; throw new Error('The half-price order is no longer open. It should have been.'); }
    const { tx } = await orderApi(`orders/cancel?account=${wallet.account}&hash=${run.steps.far.hash}`, wallet.account);
    if (tx.to.toLowerCase() !== contract.toLowerCase() || BigInt(tx.value ?? 0)) throw new Error('The cancellation does not match the order contract. Nothing was sent.');
    say('Confirm the cancellation in your wallet…');
    s.tx = await send(tx, wallet.account); save();
    say('Sent. Waiting for confirmation…');
    await confirmed(s.tx, 'The cancellation'); await until(['far'], 'cancelled', 1);
  }],
  ['approve', 'Approve the bought token once', async () => {
    run.bought ??= String(BigInt((await balances()).token) - BigInt(run.before)); save(); // only what this check bought
    if (BigInt(run.bought) <= 0n) throw new Error('No bought tokens were found in this wallet.');
    await fund({ account: wallet.account, token: run.pool.token, params: { token: run.pool.token, amountIn: run.bought, deadline: deadline() }, contract, say });
  }],
  ['sell', 'Limit sell that fills now', (s) => place(s, { side: 'sell', type: 'limit', amount: half(0), edge: 0.06 })],
  ['sellTwap', 'TWAP sell in 2 parts', (s) => place(s, { side: 'sell', type: 'twap', amount: half(1) })],
  ['sold', 'Keeper fills the sells', () => until(['sell', 'sellTwap'], 'filled', 6)],
  ['unwrap', 'Turn the ETH back', async (s) => {
    const { tx } = await orderApi(`orders/weth?account=${wallet.account}`, wallet.account);
    if (!tx) return;
    if (tx.to.toLowerCase() !== WETH || BigInt(tx.value ?? 0) || !/^0x2e1a7d4d[0-9a-f]{64}$/i.test(tx.data)) throw new Error('The unwrap does not match. Nothing was sent.');
    say('Confirm in your wallet to get ETH back…');
    s.tx = await send(tx, wallet.account); save();
    await confirmed(s.tx, 'Unwrapping');
  }],
];
const next = () => (run ? STEPS.findIndex(([id]) => !run.steps[id]?.done) : 0);

function render() {
  const at = run ? next() : -1, over = run && at < 0;
  put($('#plan'), [['Uses', `${units(sum('market', 'limit', 'far', 'twap'), 18).replace(/0+$/, '')} ETH, plus gas`], ['Comes back', 'Most of it, less pool fees, keeper fees and price moves'], ['Token', run ? run.pool.symbol : 'Picked when you start'], ['Takes', 'About 5 minutes']].map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v))));
  put($('#steps'), STEPS.map(([id, name], i) => {
    const s = run?.steps[id], state = s?.done ? 'done' : i === at ? 'now' : '';
    return h('li', { 'data-state': state }, h('span', {}, name), s?.tx ? h('a', { href: TX + s.tx, target: '_blank', rel: 'noopener' }, `${s.tx.slice(0, 8)}…`) : h('small', {}, s?.done ? 'Done' : ''));
  }));
  $('#go').textContent = !wallet.account ? 'Connect wallet and start' : over ? 'All orders passed' : run ? 'Continue' : 'Start';
  $('#go').disabled = busy || Boolean(over); $('#reset').hidden = busy || !run;
}

async function start() {
  if (busy) return;
  busy = true; render();
  try {
    if (!wallet.account) { if (!await connect()) return; load(); }
    if (run && next() < 0) return;
    if (!onChain()) await useChain();
    const terms = await api('orders/info');
    if (!terms.enabled) throw new Error(terms.reason);
    contract = terms.contract;
    if (!run) {
      say('Picking a market…');
      const pool = await pickPool(), b = await api(`balances?pool=${pool.id}&account=${wallet.account}`);
      if (BigInt(b.native) < NEEDED) throw new Error(`This wallet needs at least ${num(units(NEEDED, 18))} ETH on Robinhood Chain. It has ${num(units(b.native, 18))}.`);
      run = { pool, before: b.token, steps: {} }; save();
    }
    const who = wallet.account;
    for (let i = next(); i >= 0; i = next()) {
      if (wallet.account !== who) throw new Error('The wallet account changed. Connect the first one to continue.');
      const [id, , fn] = STEPS[i], s = (run.steps[id] ??= {});
      render(); await fn(s); s.done = true; save();
    }
    say('Every order type worked with real funds.');
  } catch (e) { say(walletError(e), true); } finally { busy = false; render(); }
}
$('#go').addEventListener('click', start);
$('#reset').addEventListener('click', () => { if (confirm('Forget this run? Open orders stay on the Trade page, where you can cancel them.')) { localStorage.removeItem(KEY()); run = null; say(''); render(); } });
onWallet(() => { if (!busy) { load(); render(); } });
load(); render();
