// Pons v3 / v2 pools on Robinhood Chain: pool keys, live price and Quoter quotes.
// Addresses: https://docs.ponsfamily.com/v3/contracts and /developers/contracts
import {
  createPublicClient, http, parseAbi, keccak256, encodeAbiParameters, zeroAddress, defineChain,
} from 'viem';

export const RPC_URL = process.env.RPC_URL || 'https://robinhood.drpc.org';

export const FACTORY_V3 = '0x134216dE473810945cD63d6c874e7a5c42E64ced';
export const HOOKS = {
  v3: ['0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc'],
  v2: [
    '0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044',
    '0x8e99D2009D60A917e9B1c00C04C077b8c0c3a044',
    '0x8E397FA55822437BCA19cEBfe5aF9B23B09D2044',
  ],
};
export const QUOTER = '0xe202BB8dd524eE9C5E679e5B5809f7A373a982Ef';
export const STATE_VIEW = '0xF3334192D15450CdD385c8B70e03f9A6bD9E673b';
const WETH = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73'.toLowerCase();
const POOL_FEE = 0; // the hook charges the fee, not the pool
const TICK_SPACING = 200;

const chain = defineChain({
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
});
export const client = createPublicClient({ chain, transport: http(RPC_URL, { timeout: 8000, retryCount: 1 }) });

export const factoryAbi = parseAbi(['function hookOf(address token) view returns (address)']);
export const stateAbi = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
]);
export const quoterAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }',
  'function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)',
]);
const launchAbi = {
  v3: parseAbi(['function launches(bytes32) view returns (bool, bool, address, address, address, address, uint16 creatorTaxBps, uint16, uint16, uint16 hookFeeBps, uint16, bool, uint64)']),
  v2: parseAbi(['function launches(bytes32) view returns (bool, bool, address, address, address, address, address, uint16 creatorTaxBps, uint16, uint16, uint16 hookFeeBps, uint16, bool)']), // 13 fields on chain, no vesting value
};

export function poolIdOf(k) {
  return keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
    [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
  ));
}

function buildKey(token, quote, hooks) {
  const [currency0, currency1] = quote.toLowerCase() < token.toLowerCase() ? [quote, token] : [token, quote];
  return { currency0, currency1, fee: POOL_FEE, tickSpacing: TICK_SPACING, hooks };
}

/** Finds the pool key whose hash is the known pool id, so a wrong hook or quote can never be used. */
export function matchKey({ id, token, quote, hooks }) {
  // Indexers report native ETH as WETH; the pool itself uses the zero address.
  const quotes = quote.toLowerCase() === WETH ? [zeroAddress, quote] : [quote];
  for (const h of hooks) for (const q of quotes) {
    const key = buildKey(token, q, h);
    if (poolIdOf(key).toLowerCase() === id.toLowerCase()) return key;
  }
  return null;
}

// Plain Uniswap v4 pools without a hook: ETH/USDG, and the stock tokens whose v4 pool is deep enough to trade.
// They are not Pons pools. Picked by hand on 25 December 2026: each quoted $1,000 within about 3% of the stock's perp price
// (GME has no perp; its $1,000 quote was within 1% of its $100 quote). Stocks left out had thin or empty v4 pools.
export const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const DIRECT_LIST = [
  ['USDG', 'Global Dollar', USDG.toLowerCase(), 'ETH', 100, 1, 6],
  ["NVDA", "NVIDIA", '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec', 'ETH', 500, 10],
  ["SPY", "SPDR S&P 500 ETF Trust", '0x117cc2133c37b721f49de2a7a74833232b3b4c0c', 'USDG', 100, 1],
  ["TSLA", "Tesla", '0x322f0929c4625ed5bad873c95208d54e1c003b2d', 'USDG', 3000, 60],
  ["AAPL", "Apple", '0xaf3d76f1834a1d425780943c99ea8a608f8a93f9', 'USDG', 3000, 60],
  ["META", "Meta Platforms", '0xc0d6457c16cc70d6790dd43521c899c87ce02f35', 'USDG', 3000, 60],
  ["GOOGL", "Alphabet Class A", '0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3', 'USDG', 3000, 60],
  ["MSFT", "Microsoft", '0xe93237c50d904957cf27e7b1133b510c669c2e74', 'USDG', 3000, 60],
  ["AMZN", "Amazon", '0x12f190a9f9d7d37a250758b26824b97ce941bf54', 'USDG', 3000, 60],
  ["MU", "Micron Technology", '0xff080c8ce2e5feadaca0da81314ae59d232d4afd', 'USDG', 500, 10],
  ["SPCX", "Space Exploration Technologies Corp. Class A Common Stock", '0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea', 'USDG', 3000, 60],
  ["AMD", "AMD", '0x86923f96303d656e4aa86d9d42d1e57ad2023fdc', 'USDG', 10000, 200],
  ["COIN", "Coinbase", '0x6330d8c3178a418788df01a47479c0ce7ccf450b', 'USDG', 10000, 200],
  ["PLTR", "Palantir Technologies", '0x894e1ec2d74ffe5aef8dc8a9e84686accb964f2a', 'USDG', 10000, 200],
  ["ORCL", "Oracle", '0xb0992820e760d836549ba69bc7598b4af75dee03', 'USDG', 10000, 200],
  ["GME", "GameStop", '0x1b0e319c6a659f002271b69db8a7df2f911c153e', 'ETH', 3000, 60],
];
export const DIRECT = new Map(DIRECT_LIST.map(([symbol, name, address, pair, fee, tickSpacing, decimals = 18]) => {
  const quote = pair === 'ETH' ? zeroAddress : USDG, [currency0, currency1] = quote.toLowerCase() < address ? [quote, address] : [address, quote];
  const key = { currency0, currency1, fee, tickSpacing, hooks: zeroAddress };
  return [poolIdOf(key), { key, stock: symbol !== 'USDG', token: { address, name, symbol, decimals, image: null },
    quote: pair === 'ETH' ? { address: zeroAddress, name: 'Ether', symbol: 'WETH', decimals: 18, image: null } : { address: USDG.toLowerCase(), name: 'Global Dollar', symbol: 'USDG', decimals: 6, image: null } }];
}));
export const directOf = (token) => [...DIRECT].find(([, d]) => d.token.address === token.toLowerCase())?.[0] ?? null;
export const USDG_POOL = directOf(USDG);
const keys = new Map([...DIRECT].map(([id, d]) => [id, d.key]));
export async function resolveKey(pool) {
  if (keys.has(pool.id)) return keys.get(pool.id);
  const args = { id: pool.id, token: pool.token.address, quote: pool.quote.address };
  let key = matchKey({ ...args, hooks: HOOKS[pool.version] });
  if (!key && pool.version === 'v3') {
    const hook = await client.readContract({ address: FACTORY_V3, abi: factoryAbi, functionName: 'hookOf', args: [args.token] });
    key = matchKey({ ...args, hooks: [hook] });
  }
  if (!key) throw Object.assign(new Error('This pool is not on a known Pons hook.'), { status: 422 });
  keys.set(pool.id, key);
  return key;
}

export const isToken0 = (key, pool) => key.currency0.toLowerCase() === pool.token.address.toLowerCase();

/** Quote asset per whole token, from the pool's sqrt price. */
export function priceFromSqrt(sqrtPriceX96, tokenIs0, tokenDecimals, quoteDecimals) {
  const raw = (Number(sqrtPriceX96) / 2 ** 96) ** 2;
  return (tokenIs0 ? raw : 1 / raw) * 10 ** (tokenDecimals - quoteDecimals);
}

/** Live prices for many pools in one multicall. Pools that fail are left out. */
export async function livePrices(pools) {
  const entries = (await Promise.all(pools.map(async (p) => [p, await resolveKey(p).catch(() => null)]))).filter(([, k]) => k);
  if (!entries.length) return {};
  const res = await client.multicall({
    contracts: entries.map(([p]) => ({ address: STATE_VIEW, abi: stateAbi, functionName: 'getSlot0', args: [p.id] })),
  });
  const out = {};
  res.forEach((r, i) => {
    const [p, k] = entries[i];
    if (r.status !== 'success' || !r.result[0]) return;
    const inQuote = priceFromSqrt(r.result[0], isToken0(k, p), p.token.decimals, p.quote.decimals);
    out[p.id] = { quote: inQuote, usd: p.quoteUsd ? inQuote * p.quoteUsd : null };
  });
  return out;
}

/** Whether a pool was ever initialized. */
export async function poolExists(id) {
  const [sqrt] = await client.readContract({ address: STATE_VIEW, abi: stateAbi, functionName: 'getSlot0', args: [id] });
  return sqrt > 0n;
}

const fees = new Map();
export async function poolFees(pool) {
  if (fees.has(pool.id)) return fees.get(pool.id);
  const key = await resolveKey(pool);
  if (DIRECT.has(pool.id)) return { hookFeeBps: key.fee / 100, creatorTaxBps: 0 }; // the pool's own fee
  const r = await client.readContract({ address: key.hooks, abi: launchAbi[pool.version], functionName: 'launches', args: [pool.id] });
  const at = pool.version === 'v3' ? [9, 6] : [10, 7];
  const f = { hookFeeBps: Number(r[at[0]]), creatorTaxBps: Number(r[at[1]]) };
  fees.set(pool.id, f);
  return f;
}

/** Exact-input quote through the Uniswap v4 Quoter. The hook's fees are already in the result. */
export async function quote(pool, side, amountIn) {
  const key = await resolveKey(pool);
  const token0 = isToken0(key, pool);
  const zeroForOne = side === 'sell' ? token0 : !token0;
  const { result } = await client.simulateContract({
    address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle',
    args: [{ poolKey: key, zeroForOne, exactAmount: amountIn, hookData: '0x' }],
  });
  return result[0];
}

// ---------- pools straight from the chain, for tokens the indexer has not listed yet ----------
const recordAbi = parseAbi([
  'struct LaunchedToken { address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold; uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists; }',
  'function getLaunchedToken(address token) view returns (LaunchedToken)',
  'function name() view returns (string)', 'function symbol() view returns (string)', 'function decimals() view returns (uint8)', 'function logo() view returns (string)',
]);
/** The v3 pool of a token launched by the Pons factory, or null when the factory never launched it. */
export async function launchedPool(token) {
  const get = (address, functionName, args = []) => client.readContract({ address, abi: recordAbi, functionName, args });
  const rec = await get(FACTORY_V3, 'getLaunchedToken', [token]).catch((e) => { if (/revert/i.test(e.message)) return null; throw e; });
  if (!rec?.exists) return null;
  const hooks = await client.readContract({ address: FACTORY_V3, abi: factoryAbi, functionName: 'hookOf', args: [token] });
  const key = buildKey(token, rec.pairToken, hooks), id = poolIdOf(key), native = rec.pairToken === zeroAddress;
  if (!await poolExists(id)) return null;
  const side = async (a) => { const [name, symbol, decimals] = await Promise.all(['name', 'symbol', 'decimals'].map((f) => get(a, f))); return { address: a.toLowerCase(), name, symbol, decimals, image: null }; };
  const [t, q, image] = await Promise.all([side(token), native ? { address: zeroAddress, name: 'Wrapped Ether', symbol: 'WETH', decimals: 18, image: null } : side(rec.pairToken), get(token, 'logo').catch(() => '')]);
  if (/^https:\/\//.test(image)) t.image = image;
  return { id, version: 'v3', token: t, quote: q };
}
