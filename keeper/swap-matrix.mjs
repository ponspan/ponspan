// Buys and sells every listed Pons market on a throwaway local copy of Robinhood Chain, through the same API and the
// same browser-side transaction check the site uses. Nothing reaches the real chain.
// Run: npm run test:swaps            SHARD=0/3 runs a third of the markets, SIZES=2,25 sets the dollar sizes,
//                                    ONLY=NOVAAI,GME picks tokens, LAUNCH=1 launches new tokens and trades those,
//                                    STOCKS=1 trades the stock tokens and USDG.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { createTestClient, createWalletClient, erc20Abi, http, parseEther, formatUnits, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkLaunch, checkSwapStep, toRaw, WETH } from '../public/guard.js';

const [shard, shards] = (process.env.SHARD || '0/1').split('/').map(Number);
const NODE = 8570 + shard * 2, SITE = NODE + 1, LOCAL = `http://127.0.0.1:${NODE}`, BASE = `http://localhost:${SITE}/api/`;
const UPSTREAM = process.env.RPC_URL || 'https://robinhood.drpc.org', SLIPPAGE = 2, SIZES = (process.env.SIZES || '2,25').split(',').map(Number);
const PM = '0x8366a39CC670B4001A1121B8F6A443A643e40951', root = path.join(import.meta.dirname, '..');
process.env.RPC_URL = LOCAL;
const children = [spawn(process.env.ANVIL || 'anvil', ['--fork-url', UPSTREAM, '--port', String(NODE), '--host', '127.0.0.1', '--silent', '--disable-min-priority-fee'], { stdio: 'inherit' })];
process.on('exit', () => children.forEach((c) => c.kill()));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(1));
const { client, DIRECT } = await import('../server/pons.js'); // only after RPC_URL points at the local copy
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn) => { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i > 80) throw e; await sleep(250); } } };
await until(() => client.getChainId());
children.push(spawn(process.execPath, ['server/index.js'], { cwd: root, stdio: 'ignore', env: { ...process.env, RPC_URL: LOCAL, PORT: String(SITE) } }));
await until(() => fetch(`${BASE}live`));

const transport = http(LOCAL, { timeout: 60000 }), chain = client.chain, node = createTestClient({ mode: 'anvil', chain, transport });
const user = createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain, transport }), me = user.account.address;
const pm = createWalletClient({ account: PM, chain, transport });
await node.setBalance({ address: me, value: parseEther('50') });
await node.impersonateAccount({ address: PM });
await node.setBalance({ address: PM, value: (await client.getBalance({ address: PM })) + parseEther('1') });
const FEES = { maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n };
// A cold local copy fetches its state from the real chain and can time out, so 5xx answers get a few tries.
const api = async (p, q, init) => {
  for (let i = 0; ; i++) {
    const r = await fetch(`${BASE}${p}?${new URLSearchParams(q)}`, init), b = await r.json();
    if (r.ok) return b;
    if (r.status < 500 || i > 3) throw new Error(`${r.status} ${b.error}`);
    await sleep(1000);
  }
};
const mined = async (hash) => { const r = await client.waitForTransactionReceipt({ hash, pollingInterval: 50 }); if (r.status !== 'success') throw new Error('REVERTED ON CHAIN'); return r; };

async function trade(m, side, amount) {
  const q = await api('swap/quote', { pool: m.id, side, amount, slippage: SLIPPAGE });
  const [spend, get] = side === 'buy' ? [m.quote, m.token] : [m.token, m.quote];
  const terms = { spend: spend.address, get: get.address, amountIn: toRaw(amount, spend.decimals), minOut: BigInt(q.minOut) };
  if (terms.amountIn !== BigInt(q.amountIn)) throw new Error('AMOUNT MISMATCH');
  const before = await api('balances', { pool: m.id, account: me });
  for (let i = 0; i < 4; i++) {
    const s = await api('swap/step', { pool: m.id, side, amountIn: q.amountIn, minOut: q.minOut, account: me });
    checkSwapStep(s, terms);
    const r = await mined(await user.sendTransaction({ ...FEES, to: s.tx.to, data: s.tx.data, value: BigInt(s.tx.value) }));
    if (s.kind !== 'swap') continue;
    const after = await api('balances', { pool: m.id, account: me }), [paid, key] = side === 'buy' ? ['quote', 'token'] : ['token', 'quote'];
    const gas = (k) => (k === 'quote' && after.quoteNative ? r.gasUsed * r.effectiveGasPrice : 0n);
    const got = BigInt(after[key]) - BigInt(before[key]) + gas(key), spent = BigInt(before[paid]) - BigInt(after[paid]) - gas(paid);
    if (got < BigInt(q.minOut)) throw new Error('RECEIVED LESS THAN THE MINIMUM');
    if (spent !== terms.amountIn) throw new Error(`SPENT ${spent}, NOT ${terms.amountIn}`);
    return { got, off: (Number(formatUnits(got, get.decimals)) / q.outNum - 1) * 100 };
  }
  throw new Error('TOO MANY STEPS');
}

const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168', ZERO = `0x${'0'.repeat(40)}`;
/** Launches a token the way the site does, then hands back its pool for trading. */
async function launch(symbol, over) {
  const t = { name: `Local ${symbol}`, symbol, logo: 'https://ponspan.com/mark.svg', description: 'Local test', twitter: '', website: 'https://ponspan.com', pair: ZERO, taxBps: 0, buyback: false, buy: '0', salt: toHex(randomBytes(32)), account: me, ...over };
  const b = await api('launch/build', {}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(t) });
  checkLaunch(b, t, b.fee);
  const { transactionHash: hash } = await mined(await user.sendTransaction({ ...FEES, to: b.tx.to, data: b.tx.data, value: BigInt(b.tx.value) }));
  const made = await api('launch/created', { hash });
  if (made.status !== 'success' || made.token.toLowerCase() !== b.token.toLowerCase()) throw new Error('LAUNCH NOT FOUND AFTERWARDS');
  const pool = await api('pool', { q: made.token }), held = BigInt((await api('balances', { pool: pool.id, account: me })).token);
  if (pool.token.symbol !== symbol || (t.buy !== '0') !== (held > 0n)) throw new Error('THE LAUNCHED POOL IS NOT AS ORDERED');
  console.log(`launched ${symbol} at ${made.token}, opening buy ${formatUnits(held, 18)} tokens, price $${pool.priceUsd}`);
  await node.increaseTime({ seconds: 10 }); await node.mine({ blocks: 1 }); // past the 3 second snipe tax
  return pool;
}
const stocks = process.env.STOCKS && await Promise.all([...DIRECT.keys()].filter((_, i) => i % shards === shard).map((q) => api('pool', { q })));
const only = process.env.ONLY?.split(','), all = await api('markets', {});
const markets = stocks ? stocks : process.env.LAUNCH
  ? [await launch('LOCALA', {}), await launch('LOCALB', { buy: String(parseEther('0.01')), taxBps: 200 }), await launch('LOCALC', { pair: USDG, buyback: true })]
  : all.filter((m, i) => (only ? only.includes(m.token.symbol) : i % shards === shard));
const out = { ok: 0, refused: [], bad: [] };
const sorry = /^4(09|22) /; // the site said no before anything was sent
let worst = 0;
for (const m of markets) for (const usd of SIZES) {
  const name = `${m.token.symbol}/${m.quote.symbol} ${m.version} $${usd}`; let step = 'fund';
  try {
    const amount = (usd / m.quoteUsd).toFixed(Math.min(m.quote.decimals, 12));
    if (![WETH, ZERO].includes(m.quote.address.toLowerCase())) await mined(await pm.writeContract({ ...FEES, address: m.quote.address, abi: erc20Abi, functionName: 'transfer', args: [me, toRaw(amount, m.quote.decimals) + 10n] })); // stock tokens rescale balances, so a transfer can land a unit short
    step = 'buy'; const b = await trade(m, 'buy', amount); out.ok++;
    step = 'sell'; const s = await trade(m, 'sell', formatUnits(b.got, m.token.decimals)); out.ok++;
    worst = Math.max(worst, Math.abs(b.off), Math.abs(s.off));
  } catch (e) { (sorry.test(e.message) ? out.refused : out.bad).push(`${name} ${step}: ${e.shortMessage ?? e.message}`); }
}
console.log(`${markets.length} of ${all.length} markets, sizes $${SIZES.join(' and $')}`);
console.log(`${out.ok} swaps filled at or above the minimum; largest gap to the quote ${worst.toFixed(4)}%`);
console.log(`${out.refused.length} refused before sending`, out.refused);
console.log(`${out.bad.length} problems`, out.bad);
process.exit(out.bad.length ? 1 : 0);
