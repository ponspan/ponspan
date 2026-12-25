// The signed order format shared by the contract, the keeper and (later) the trade page,
// plus the pure rules that decide when a slice may be sent.
import { parseAbi, zeroAddress } from 'viem';

export const CHAIN_ID = 4663;
export const WETH = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73';
export const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';

const POOL = [
  { name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' },
  { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' },
];
const ORDER = [
  { name: 'maker', type: 'address' }, { name: 'pool', type: 'PoolKey' }, { name: 'zeroForOne', type: 'bool' },
  { name: 'amountIn', type: 'uint128' }, { name: 'minOut', type: 'uint128' }, { name: 'slices', type: 'uint16' },
  { name: 'interval', type: 'uint32' }, { name: 'start', type: 'uint40' }, { name: 'deadline', type: 'uint40' },
  { name: 'fee', type: 'uint128' }, { name: 'feeOnInput', type: 'bool' }, { name: 'executor', type: 'address' },
  { name: 'epoch', type: 'uint256' }, { name: 'salt', type: 'uint256' },
];

export const typedData = (order, contract) => ({
  domain: { name: 'Ponspan Orders', version: '1', chainId: CHAIN_ID, verifyingContract: contract },
  types: { PoolKey: POOL, Order: ORDER }, primaryType: 'Order', message: order,
});

const fields = (list) => list.map((f) => `${f.type} ${f.name};`).join(' ');
export const ordersAbi = parseAbi([
  `struct PoolKey { ${fields(POOL)} }`, `struct Order { ${fields(ORDER)} }`,
  'function fill(Order o, bytes signature, uint256 minOutNow) returns (uint256 received)',
  'function cancel(Order o)', 'function cancelAll()',
  'function progress(bytes32) view returns (uint16 filled, uint40 nextAt, bool cancelled)',
  'function epochs(address) view returns (uint256)',
  'event Filled(bytes32 indexed hash, address indexed maker, uint16 slice, uint256 amountIn, uint256 amountOut, uint256 fee)',
  'error NotExecutor()', 'error BadOrder()', 'error BadSignature()', 'error Cancelled()', 'error Complete()', 'error TooEarly(uint256 at)',
  'error Expired()', 'error TooLittleReceived(uint256 received, uint256 required)', 'error PartialFill()', 'error TokenTransferFailed()',
]);

const MAX = { uint16: 2n ** 16n, uint24: 2n ** 24n, uint32: 2n ** 32n, uint40: 2n ** 40n, uint128: 2n ** 128n, uint256: 2n ** 256n };
const SMALL = new Set(['uint16', 'uint24', 'uint32', 'uint40', 'int24']); // the sizes viem hands around as numbers

function readField({ name, type }, value) {
  const bad = () => { throw new Error(`Order field ${name} is not valid.`); };
  if (type === 'PoolKey') return readFields(POOL, value);
  if (type === 'address') return /^0x[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : bad();
  if (type === 'bool') return typeof value === 'boolean' ? value : bad();
  if (!/^\d{1,78}$/.test(String(value))) bad();
  const n = BigInt(value);
  if (n >= (MAX[type] ?? 2n ** 23n)) bad();
  return SMALL.has(type) ? Number(n) : n;
}
function readFields(list, value) {
  if (!value || typeof value !== 'object') throw new Error('The order is incomplete.');
  return Object.fromEntries(list.map((f) => [f.name, readField(f, value[f.name])]));
}
/** Reads an order from JSON (big numbers as strings), rejecting anything that does not fit its type. */
export const parseOrder = (json) => readFields(ORDER, json);
export const toJson = (value) => JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? String(v) : v));

const erc20Of = (currency) => (currency === zeroAddress ? WETH.toLowerCase() : currency);
/** The two assets of an order as ERC-20s, and which one is the quote asset. */
export function assets(o) {
  const [a, b] = o.zeroForOne ? [o.pool.currency0, o.pool.currency1] : [o.pool.currency1, o.pool.currency0];
  const input = erc20Of(a), output = erc20Of(b);
  const known = (x) => x === WETH.toLowerCase() || x === USDG.toLowerCase();
  return { input, output, quote: known(input) ? input : known(output) ? output : null, buying: known(input) };
}

/** Mirrors sliceOf in the contract. */
export function sliceOf(o, index) {
  const n = BigInt(o.slices), i = BigInt(index), each = o.amountIn / n;
  const amountIn = i + 1n === n ? o.amountIn - each * i : each;
  return { amountIn, minOut: (o.minOut * amountIn + o.amountIn - 1n) / o.amountIn };
}

/** Where an order stands, from chain state alone, so a restart never loses or repeats a slice. */
export function stateOf(o, { filled, nextAt, cancelled, epoch }, now) {
  if (filled >= o.slices) return { status: 'filled' };
  if (cancelled || epoch !== o.epoch) return { status: 'cancelled' };
  if (now > o.deadline) return { status: 'expired' };
  const at = Math.max(nextAt, o.start);
  return now < at ? { status: 'open', waitUntil: at } : { status: 'open', due: true, ...sliceOf(o, filled) };
}

/** Compares a fresh quote with the signed floor. Returns the minimum to enforce, or null to keep waiting. */
export function decide(o, slice, quoted, toleranceBps) {
  const net = o.feeOnInput ? quoted : quoted - o.fee;
  if (net < slice.minOut) return null;
  const guarded = (net * BigInt(10000 - toleranceBps)) / 10000n;
  return guarded > slice.minOut ? guarded : slice.minOut;
}

/** Rules that need no network. Returns nothing; throws with a message the user can act on. */
export function checkRules(o, now, { executor, minFee, maxDays = 90 }) {
  const no = (m) => { throw new Error(m); };
  if (executor && o.executor !== executor.toLowerCase()) no('The order names a different executor.');
  if (o.slices < 1 || o.slices > 200) no('Use 1 to 200 slices.');
  if (o.slices > 1 && o.interval < 30) no('Leave at least 30 seconds between slices.');
  if (o.amountIn < BigInt(o.slices)) no('The amount is too small.');
  if (o.minOut === 0n) no('Every order needs a minimum to receive.');
  if (o.deadline > now + maxDays * 86400) no(`Orders can run for at most ${maxDays} days.`);
  if (o.deadline <= Math.max(now, o.start) + (o.slices - 1) * o.interval) no('The deadline is too soon for every slice to fill.');
  const { quote, buying } = assets(o);
  if (!quote) no('Only ETH and USDG pools are supported.');
  if (o.feeOnInput !== buying) no('The keeper fee has to come from the quote asset.');
  const floor = minFee[quote];
  if (o.fee < floor) no(`The keeper fee has to be at least ${floor} per slice.`);
  if (o.feeOnInput && sliceOf(o, 0).amountIn <= o.fee) no('Each slice has to be larger than the keeper fee.');
}
