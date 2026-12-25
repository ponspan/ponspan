// Limit and TWAP orders from the browser wallet. This file drafts orders, works out which approvals are
// missing, and passes signed orders to the keeper. It never signs anything.
import { randomBytes } from 'node:crypto';
import { encodeFunctionData, erc20Abi, formatUnits, isAddress, parseAbi, parseUnits, zeroAddress } from 'viem';
import { client, livePrices, poolIdOf, quote } from './pons.js';
import { PERMIT2, buildApprove, buildPermit, legs, permit2Abi } from './swap.js';
import { WETH, assets, ordersAbi, parseOrder, sliceOf, toJson, typedData } from '../keeper/orders.js';

const CONTRACT = process.env.ORDERS_ADDRESS || '';
const KEEPER = process.env.KEEPER_URL || 'http://127.0.0.1:4664';
const TOKEN = process.env.KEEPER_TOKEN || '';
const GAS_RESERVE = 300_000_000_000_000n; // the same 0.0003 ETH the trade page keeps back
const MAX_FEE_SHARE = 5n; // percent of a slice
const wethAbi = parseAbi(['function deposit() payable', 'function withdraw(uint256 amount)']);
const fail = (status, message) => Object.assign(new Error(message), { status });
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

async function keeper(path, init) {
  let res;
  const headers = { ...init?.headers, ...(TOKEN && { authorization: `Bearer ${TOKEN}` }) };
  try { res = await fetch(KEEPER + path, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(20000) }); } catch { throw fail(503, 'The keeper is not running, so orders cannot be read or placed.'); }
  const body = await res.json().catch(() => null);
  if (res.status === 401 || res.status === 421) throw fail(503, 'The keeper refused this server. Orders are paused.');
  if (!res.ok) throw fail(res.status, body?.error ?? 'The keeper did not answer.');
  return body;
}

let known = null;
/** Whether orders are available, and the terms the keeper works on. */
export async function info() {
  if (!isAddress(CONTRACT)) return { enabled: false, reason: 'Limit and TWAP orders open once the order contract is deployed.' };
  // The token and the orders must not cross the internet in the clear, and a public site must not show orders to anyone who asks.
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(KEEPER);
  if ((!local || process.env.VERCEL) && !(TOKEN.length >= 32 && KEEPER.startsWith('https://'))) return { enabled: false, reason: 'Limit and TWAP orders are not set up on this site yet.' };
  if (known) return known;
  let k;
  try { k = await keeper('/info'); } catch (e) { return { enabled: false, reason: e.message }; }
  if (!same(k.contract, CONTRACT)) return { enabled: false, reason: 'The keeper uses a different order contract.' };
  if (!k.executor) return { enabled: false, reason: 'The keeper is in watch-only mode.' };
  return (known = { enabled: true, contract: CONTRACT, executor: k.executor, minFee: k.minFee, signIn: Boolean(TOKEN) });
}
async function ready() { const i = await info(); if (!i.enabled) throw fail(503, i.reason); return i; }

const chainNow = async () => Number((await client.getBlock()).timestamp);
const records = async (account) => (await keeper(`/orders?maker=${account}`)).map((r) => ({ ...r, order: parseOrder(r.order) }));
const left = (r) => { let sum = 0n; for (let i = r.filled; i < r.order.slices; i++) sum += sliceOf(r.order, i).amountIn; return sum; };

/** What this wallet's open orders still have to spend of one token, and how long they need it. */
async function reserved(account, token) {
  const mine = (await records(account)).filter((r) => r.status === 'open' && same(assets(r.order).input, token));
  return { amount: mine.reduce((s, r) => s + left(r), 0n), deadline: Math.max(0, ...mine.map((r) => r.order.deadline)) };
}
/** For market swaps, which share the token's Permit2 approval with open orders. */
export async function reservedForSwap(account, token) {
  if (!isAddress(CONTRACT)) return 0n;
  return (await reserved(account, token)).amount;
}

/** Turns the ticket into an order. Without an account it only prices it. */
export async function draft(pool, { side, type, amount, price, floorPct, slices, minutes, days, account }) {
  const terms = await ready();
  if (Date.now() - pool.at > 300_000) throw fail(503, 'The dollar price is out of date. Try again in a moment.'); // it turns a USD limit into the signed one
  const { key, zeroForOne } = await legs(pool, side);
  const buying = side === 'buy', [spend, get] = buying ? [pool.quote, pool.token] : [pool.token, pool.quote];
  const amountIn = parseUnits(amount, spend.decimals);
  if (amountIn === 0n) throw fail(400, 'Enter an amount above zero.');
  const twap = type === 'twap', n = twap ? slices : 1;
  if (twap && !(Number.isInteger(n) && n >= 2 && n <= 200)) throw fail(400, 'Use 2 to 200 slices.');
  const interval = twap ? Math.floor((minutes * 60) / n) : 0;
  if (twap && !(interval >= 30)) throw fail(400, 'Leave at least 30 seconds between slices.');
  if (!twap && !(price > 0)) throw fail(400, 'Enter a limit price.');
  if (twap && !(floorPct >= 1 && floorPct <= 50)) throw fail(400, 'Set the worst price between 1 and 50% below now.');
  if (!twap && ![1, 7, 30, 90].includes(days)) throw fail(400, 'Choose how long the order stays open.');
  if (!['v2', 'v3'].includes(pool.version)) throw fail(422, 'Limit and TWAP orders cover Pons pools only.');
  if (!pool.quoteUsd) throw fail(503, `No USD price for ${pool.quote.symbol} right now.`);

  const quoteErc = same(pool.quote.address, zeroAddress) ? WETH : pool.quote.address;
  const fee = BigInt(terms.minFee[quoteErc.toLowerCase()] ?? 0);
  if (!fee) throw fail(422, 'Limit and TWAP orders cover ETH and USDG pools only.');
  const slice = amountIn / BigInt(n);
  if (buying && fee * 100n > slice * MAX_FEE_SHARE) throw fail(422, `That is too small: the keeper fee of ${formatUnits(fee, pool.quote.decimals)} would take more than ${MAX_FEE_SHARE}% of each fill.`);
  const [gross, prices, start, epoch] = await Promise.all([
    quote(pool, side, buying ? slice - fee : slice).catch((e) => { throw /revert/i.test(e.message) ? fail(422, 'The pool cannot fill this size. Try a smaller amount.') : fail(503, 'The chain did not answer. Try again.'); }),
    livePrices([pool]), chainNow(),
    account ? client.readContract({ address: CONTRACT, abi: ordersAbi, functionName: 'epochs', args: [account] }) : 0n,
  ]);
  if (!buying && fee * 100n > gross * MAX_FEE_SHARE) throw fail(422, `That is too small: the keeper fee of ${formatUnits(fee, pool.quote.decimals)} would take more than ${MAX_FEE_SHARE}% of each fill.`);
  const spot = prices[pool.id]?.quote;
  if (!spot) throw fail(503, 'No live price for this pool.');
  const now = ((buying ? gross : gross - fee) * amountIn) / slice; // net of fees, for the whole order
  const limit = price / pool.quoteUsd; // the contract knows the quote asset, not dollars
  const minOut = twap ? (now * BigInt(Math.round((100 - floorPct) * 100))) / 10000n
    : parseUnits((buying ? Number(amount) / limit : Number(amount) * limit).toFixed(get.decimals), get.decimals);
  if (minOut <= 0n || minOut >= 2n ** 128n || amountIn >= 2n ** 128n) throw fail(400, 'That amount or price is out of range.');
  const deadline = start + (twap ? n * interval + 86400 : days * 86400);
  const order = {
    maker: (account ?? zeroAddress).toLowerCase(), pool: key, zeroForOne, amountIn, minOut, slices: n, interval, start, deadline, fee, feeOnInput: buying,
    executor: terms.executor.toLowerCase(), epoch, salt: BigInt(`0x${randomBytes(16).toString('hex')}`),
  };
  const num = (v, d) => Number(formatUnits(v, d)), minNum = num(minOut, get.decimals), perToken = buying ? Number(amount) / minNum : minNum / Number(amount);
  return {
    order: account ? order : null, typed: account ? withDomain(typedData(order, CONTRACT)) : null,
    input: assets(order).input, amountIn, deadline, slices: n, interval,
    amount: Number(amount), nowOut: num(now, get.decimals), minOut: minNum, fee: num(fee * BigInt(n), pool.quote.decimals),
    limitQuote: perToken, limitUsd: perToken * pool.quoteUsd, spotUsd: spot * pool.quoteUsd,
  };
}
const withDomain = (t) => ({ ...t, types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...t.types } });

/** The next transaction needed before this wallet's orders can be filled, or `ready`. */
export async function nextFunding({ account, token, amount, deadline }) {
  await ready();
  const held = await reserved(account, token), need = held.amount + amount, until = Math.max(held.deadline, deadline);
  const read = (functionName, args) => client.readContract({ address: token, abi: erc20Abi, functionName, args });
  const [balance, allowed, [permitted, expires], native] = await Promise.all([
    read('balanceOf', [account]), read('allowance', [account, PERMIT2]),
    client.readContract({ address: PERMIT2, abi: permit2Abi, functionName: 'allowance', args: [account, token, CONTRACT] }), client.getBalance({ address: account }),
  ]);
  if (balance < need) {
    if (!same(token, WETH)) throw fail(422, held.amount ? 'Your balance does not cover this together with your open orders.' : 'Your balance does not cover this order.');
    const wrap = need - balance;
    if (native < wrap + GAS_RESERVE) throw fail(422, 'Not enough ETH for this order, your open orders and gas.');
    return { kind: 'wrap', tx: { to: WETH, value: wrap, data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }) } };
  }
  if (allowed < need) return { kind: 'approve', tx: buildApprove(token, need) };
  if (permitted < need || expires < until) return { kind: 'permit', tx: buildPermit(token, need, until, CONTRACT) };
  return { kind: 'ready' };
}
export async function fundingFor(account, hash) {
  const r = await find(account, hash);
  return nextFunding({ account, token: assets(r.order).input, amount: 0n, deadline: 0 });
}
async function find(account, hash) {
  const r = (await records(account)).find((x) => x.hash === hash);
  if (!r) throw fail(404, 'That order was not found.');
  return r;
}

export async function submit(body) {
  await ready();
  return keeper('/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
}
export async function cancelTx(account, hash) {
  const { order } = await find(account, hash);
  return { to: CONTRACT, value: 0n, data: encodeFunctionData({ abi: ordersAbi, functionName: 'cancel', args: [order] }) };
}

/** WETH that no open order needs, and the transaction that turns it back into ETH. */
export async function spareWeth(account) {
  const [balance, held] = await Promise.all([client.readContract({ address: WETH, abi: erc20Abi, functionName: 'balanceOf', args: [account] }), reserved(account, WETH)]);
  const spare = balance > held.amount ? balance - held.amount : 0n;
  return { spare, tx: spare ? { to: WETH, value: 0n, data: encodeFunctionData({ abi: wethAbi, functionName: 'withdraw', args: [spare] }) } : null };
}

/** Orders as the page shows them. */
export async function list(account, poolById) {
  await ready();
  const rows = await Promise.all((await records(account)).map(async (r) => {
    const o = r.order, { buying } = assets(o), id = poolIdOf(o.pool), pool = await poolById(id).catch(() => null);
    const base = { hash: r.hash, input: assets(o).input, pool: id, side: buying ? 'buy' : 'sell', type: o.slices > 1 ? 'twap' : 'limit', status: r.status, filled: r.filled, slices: o.slices, deadline: o.deadline, createdAt: r.createdAt, note: r.note, fills: r.fills.map(({ tx, at }) => ({ tx, at })) };
    if (!pool) return base;
    const [spend, get] = buying ? [pool.quote, pool.token] : [pool.token, pool.quote], num = (v, d) => Number(formatUnits(BigInt(v), d));
    const amount = num(o.amountIn, spend.decimals), minOut = num(o.minOut, get.decimals), limitQuote = buying ? amount / minOut : minOut / amount;
    return { ...base, symbol: pool.token.symbol, amount, minOut, got: num(r.fills.reduce((s, f) => s + BigInt(f.amountOut), 0n), get.decimals), limitUsd: limitQuote * pool.quoteUsd };
  }));
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}
export { toJson };
