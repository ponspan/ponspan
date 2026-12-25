// Real market swaps through Uniswap's Universal Router. This file only builds and simulates
// transactions: the user's wallet signs and sends them, and no key ever reaches the server.
import {
  encodeAbiParameters, encodeFunctionData, encodePacked, erc20Abi, parseAbi, parseAbiParameters, zeroAddress, isAddressEqual, parseEventLogs,
} from 'viem';
import { client, resolveKey, isToken0, USDG } from './pons.js';

// Both addresses are listed at https://docs.ponsfamily.com/developers/contracts
export const ROUTER = '0x8876789976dEcBfCbBbe364623C63652db8C0904';
export const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const V4_SWAP = 0x10;
const SWAP_EXACT_IN_SINGLE = 0x06, SETTLE_ALL = 0x0c, TAKE_ALL = 0x0f;

const routerAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
export const permit2Abi = parseAbi([
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
]);
// This router release carries a per-hop price limit before hookData. Zero turns it off; minOut protects the swap.
const swapParams = parseAbiParameters([
  'SwapParams params',
  'struct SwapParams { PoolKey poolKey; bool zeroForOne; uint128 amountIn; uint128 amountOutMinimum; uint256 minHopPriceX36; bytes hookData; }',
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
]);
const currencyAmount = parseAbiParameters('address currency, uint256 amount');

export async function legs(pool, side) {
  const key = await resolveKey(pool);
  const token0 = isToken0(key, pool);
  const zeroForOne = side === 'sell' ? token0 : !token0;
  return { key, zeroForOne, input: zeroForOne ? key.currency0 : key.currency1, output: zeroForOne ? key.currency1 : key.currency0 };
}
export const isNative = (a) => isAddressEqual(a, zeroAddress);

export function buildSwap({ key, zeroForOne, input, output }, amountIn, minOut, deadline) {
  const actions = encodePacked(['uint8', 'uint8', 'uint8'], [SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL]);
  const params = [
    encodeAbiParameters(swapParams, [{ poolKey: key, zeroForOne, amountIn, amountOutMinimum: minOut, minHopPriceX36: 0n, hookData: '0x' }]),
    encodeAbiParameters(currencyAmount, [input, amountIn]),
    encodeAbiParameters(currencyAmount, [output, minOut]),
  ];
  return {
    to: ROUTER, value: isNative(input) ? amountIn : 0n,
    data: encodeFunctionData({ abi: routerAbi, functionName: 'execute', args: [
      encodePacked(['uint8'], [V4_SWAP]), [encodeAbiParameters(parseAbiParameters('bytes, bytes[]'), [actions, params])], deadline,
    ] }),
  };
}

export const buildApprove = (token, amount) => ({ to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [PERMIT2, amount] }) });
export const buildPermit = (token, amount, expiration, spender = ROUTER) => ({ to: PERMIT2, value: 0n, data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [token, spender, amount, expiration] }) });

export async function balances(pool, account) {
  const { key } = await legs(pool, 'buy');
  const quote = isToken0(key, pool) ? key.currency1 : key.currency0;
  const erc = (a) => client.readContract({ address: a, abi: erc20Abi, functionName: 'balanceOf', args: [account] });
  const [native, token, quoteErc] = await Promise.all([client.getBalance({ address: account }), erc(pool.token.address), isNative(quote) ? null : erc(quote)]);
  return { native, token, quote: quoteErc ?? native, quoteNative: isNative(quote) };
}

/** The next transaction the wallet has to sign: an exact-amount approval while one is missing, then the swap. */
export async function nextStep({ pool, side, amountIn, minOut, account, reservedFor = async () => 0n }) {
  const l = await legs(pool, side), now = Math.floor(Date.now() / 1000);
  if (!isNative(l.input)) {
    const [reserved, allowed, [amount, expiration]] = await Promise.all([
      reservedFor(account, l.input),
      client.readContract({ address: l.input, abi: erc20Abi, functionName: 'allowance', args: [account, PERMIT2] }),
      client.readContract({ address: PERMIT2, abi: permit2Abi, functionName: 'allowance', args: [account, l.input, ROUTER] }),
    ]);
    // Open limit and TWAP orders draw on the same approval, so leave them their share.
    if (allowed < amountIn + reserved) return { kind: 'approve', tx: buildApprove(l.input, amountIn + reserved) };
    if (amount < amountIn || expiration < now + 120) return { kind: 'permit', tx: buildPermit(l.input, amountIn, now + 1800) };
  }
  const tx = buildSwap(l, amountIn, minOut, BigInt(now + 300));
  await client.call({ account, ...tx }); // throws when the swap would revert
  return { kind: 'swap', tx };
}

/** Whether a transaction is pending, went through or failed. */
export async function status(hash) {
  const r = await client.getTransactionReceipt({ hash }).catch((e) => { if (e.name === 'TransactionReceiptNotFoundError') return null; throw e; });
  return !r ? 'pending' : r.status === 'success' ? 'success' : 'failed';
}

/** Receipt status, plus the exact amount received when the output is an ERC-20. */
export async function receipt(hash, pool, side, account) {
  const r = await client.getTransactionReceipt({ hash }).catch((e) => { if (e.name === 'TransactionReceiptNotFoundError') return null; throw e; });
  if (!r) return { status: 'pending' };
  if (r.status !== 'success') return { status: 'failed' };
  const { output } = await legs(pool, side);
  if (isNative(output)) return { status: 'success' };
  const got = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: r.logs })
    .filter((x) => isAddressEqual(x.address, output) && isAddressEqual(x.args.to, account)).reduce((s, x) => s + x.args.value, 0n);
  return { status: 'success', received: got || undefined };
}

export const LIGHTER = '0x94bAB9693Ba2f6358507eFfcbd372b0660AFfF9d'; // docs.lighter.xyz, and layer1BasicInfo on its API
export async function marginOf(account) {
  const [usdg, allowance, eth] = await Promise.all([
    client.readContract({ address: USDG, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
    client.readContract({ address: USDG, abi: erc20Abi, functionName: 'allowance', args: [account, LIGHTER] }), client.getBalance({ address: account }),
  ]);
  return { usdg, allowance, eth };
}
