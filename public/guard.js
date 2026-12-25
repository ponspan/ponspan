// Last check before the wallet opens. The server builds each transaction; this file makes sure it is the one the
// user reviewed, so a tampered answer from the server can never ask the wallet for something else.
export const ROUTER = '0x8876789976decbfcbbbe364623c63652db8c0904';
export const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
export const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const ZERO = '0x0000000000000000000000000000000000000000';

const low = (a) => String(a).toLowerCase();
const num = (w) => BigInt(`0x${w || '0'}`);
const isAddr = (w, a) => w === low(a).slice(2).padStart(64, '0');
function read(tx) {
  const m = /^0x([0-9a-f]{8})((?:[0-9a-f]{64})*)$/.exec(low(tx?.data));
  return { to: low(tx?.to), value: BigInt(tx?.value ?? 0), fn: m?.[1], w: m?.[2].match(/.{64}/g) ?? [] };
}

const approves = ({ to, value, fn, w }, token) => to === low(token) && value === 0n && fn === '095ea7b3' && w.length === 2 && isAddr(w[0], PERMIT2);
const permits = ({ to, value, fn, w }, token, spender, amount) => to === PERMIT2 && value === 0n && fn === '87517c45' && w.length === 4
  && isAddr(w[0], token) && isAddr(w[1], spender) && (amount == null || num(w[2]) === amount);

// The one swap layout buildSwap writes: a single exact-input pool swap that pays the sender. Offsets and lengths
// are fixed, so any extra command or recipient changes them.
const LAYOUT = { 0: 0x60, 1: 0xa0, 3: 1, 5: 1, 6: 0x20, 7: 0x360, 8: 0x40, 9: 0x80, 10: 3, 12: 3, 13: 0x60, 14: 0x200, 15: 0x260, 16: 0x180, 17: 0x20, 26: 0, 27: 0x140, 28: 0, 29: 0x40, 32: 0x40 };
function swaps({ to, value, fn, w }, { spend, get, amountIn, minOut }) {
  if (to !== ROUTER || fn !== '3593564c' || w.length !== 35) return false;
  if (!Object.entries(LAYOUT).every(([i, v]) => num(w[i]) === BigInt(v))) return false;
  if (w[4] !== '10'.padEnd(64, '0') || w[11] !== '060c0f'.padEnd(64, '0')) return false;
  if (num(w[23]) > 1n) return false;
  const [input, output] = num(w[23]) ? [w[18], w[19]] : [w[19], w[18]];
  const native = num(input) === 0n;
  const matches = (word, token) => isAddr(word, token) || (num(word) === 0n && [WETH, ZERO].includes(low(token)));
  return matches(input, spend) && matches(output, get) && w[30] === input && w[33] === output
    && num(w[24]) === amountIn && num(w[31]) === amountIn && num(w[25]) === minOut && num(w[34]) === minOut
    && value === (native ? amountIn : 0n);
}

const stop = () => { throw new Error('The server returned a transaction that does not match your review. Nothing was sent.'); };
/** Market swaps: `t` holds the reviewed terms in raw units. */
export function checkSwapStep({ kind, tx }, t) {
  const x = read(tx);
  const ok = kind === 'approve' ? approves(x, t.spend) : kind === 'permit' ? permits(x, t.spend, ROUTER, t.amountIn) : kind === 'swap' && swaps(x, t);
  if (!ok) stop();
}
/** Funding for signed orders: wrap ETH, or approve one token for the order contract. */
export function checkFundingStep({ kind, tx }, { token, contract }) {
  const x = read(tx);
  const ok = kind === 'wrap' ? x.to === WETH && x.fn === 'd0e30db0' && !x.w.length && low(token) === WETH
    : kind === 'approve' ? approves(x, token) : kind === 'permit' && permits(x, token, contract);
  if (!ok) stop();
}
/** "1.50" with 18 decimals as a raw amount, without floating point. */
export function toRaw(text, decimals) {
  const [a, b = ''] = String(text).trim().split('.');
  return BigInt(a + b.slice(0, decimals).padEnd(decimals, '0'));
}

// ---------- launches ----------
export const FACTORY = '0x134216de473810945cd63d6c874e7a5c42e64ced';
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const str = (s) => { const b = [...new TextEncoder().encode(s)].map((x) => x.toString(16).padStart(2, '0')).join(''); return word(b.length / 2) + b.padEnd(Math.ceil(b.length / 64) * 64, '0'); };
/** ABI tuple: strings and nested tuples go behind an offset, everything else is one word. */
function tuple(parts) {
  let at = parts.length * 32, head = '', tail = '';
  for (const p of parts) { if (typeof p === 'object') { head += word(at); tail += p.data; at += p.data.length / 2; } else head += p; }
  return head + tail;
}
/** The exact launch call for what the form shows, written here rather than taken from the server. */
export function encodeLaunch(t, economics) {
  const s = (v) => ({ data: str(v) }), socials = { data: tuple([t.twitter, '', '', t.website, ''].map(s)) };
  const params = { data: tuple([s(t.name), s(t.symbol), s(t.logo), s(t.description), socials, word(t.account), word(t.taxBps), word(t.buyback ? 1 : 0), low(economics).slice(2), low(t.salt).slice(2)]) };
  return `0xf7c32e02${tuple([params, word(0), word(t.pair), word(t.buy), word(0)])}`;
}
/** `fee` is the launch fee the review showed, and `t` the reviewed form. */
export function checkLaunch({ tx, economics }, t, fee) {
  const fine = /^0x[0-9a-f]{64}$/i.test(economics ?? '') && low(tx?.to) === FACTORY && BigInt(tx.value ?? 0) === BigInt(fee) + BigInt(t.buy)
    && BigInt(fee) <= 10n ** 16n && low(tx.data) === encodeLaunch(t, economics);
  if (!fine) stop();
}

// ---------- perpetual margin ----------
export const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168', LIGHTER = '0x94bab9693ba2f6358507effcbd372b0660afff9d';
export const encodeApprove = (spender, amount) => `0x095ea7b3${word(spender)}${word(amount)}`;
/** deposit(address to, uint16 assetIndex, uint8 routeType, uint256 amount): USDG is asset 3, route 0 is perpetuals. */
export const encodeDeposit = (to, amount) => `0x8a857083${word(to)}${word(3)}${word(0)}${word(amount)}`;
