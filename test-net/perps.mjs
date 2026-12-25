// Real orders on Lighter's Robinhood Chain testnet with a throwaway wallet and play money. Run: npm run test:perps
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createClient, loadSigner, plan } from '../public/perps-client.js';

const dir = path.join(import.meta.dirname, '../vendor/lighter'), net = { base: 'https://api.rh-testnet.lighter.xyz/api/v1', chainId: 300 };
await import(path.join(dir, 'go-runtime.js'));
await loadSigner(async () => gunzipSync(await readFile(path.join(dir, 'signer.bin'))));
const user = privateKeyToAccount(generatePrivateKey()), c = createClient(net), ok = (m) => console.log(`ok  ${m}`), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what) => { for (let i = 0; i < 20; i++) { const v = await fn(); if (v) return v; await sleep(1000); } throw new Error(`Timed out: ${what}`); };

assert.equal(await c.find(user.address), null); ok('a new wallet has no account');
const f = await (await fetch(`${net.base}/faucet?l1_address=${user.address}&do_l1_transfer=false`)).json(); assert.equal(f.code, 200, JSON.stringify(f));
const index = await until(() => c.find(user.address), 'the test account'); ok(`test account ${index} opened`);
const key = await c.register(user.address, index, (text) => { console.log(text.replace(/^/gm, '      | ')); return user.signMessage({ message: text }); }); ok('trading key registered');
const id = Number(process.env.MARKET ?? 4095), m = await c.market(id); console.log(m, await c.account(index));

await c.leverage(id, 2000); ok('leverage set to 5x');
const book = await c.book(id), size = String(Math.max(+m.minBase, 25 / m.mark));
const done = await c.fill(plan(m, { side: 'long', type: 'market', size, slippage: 1 }, book)); assert.ok(Math.abs(done.filled / done.wanted - 1) < 1e-6, JSON.stringify(done));
let a = await until(async () => { const x = await c.account(index); return x.positions.length && x; }, 'the position'); assert.equal(a.positions[0].side, 'long'); console.log(a.positions[0]); ok('market long filled');
const low = (m.mark * 0.9).toFixed(m.priceDecimals); await c.order(plan(m, { side: 'long', type: 'limit', size, price: low }, book));
const [o] = await until(async () => { const x = await c.orders(id); return x.length && x; }, 'the limit order'); assert.equal(+o.price, +low); ok('limit order rests on the book');
await c.cancel(id, o.id); await until(async () => !(await c.orders(id)).length, 'the cancel'); ok('limit order cancelled');
const again = createClient(net); await again.resume(key); ok('a reload picks up the same key');
await again.order(plan(m, { side: 'short', type: 'market', size: a.positions[0].size, slippage: 1, reduceOnly: true }, await c.book(id)));
await until(async () => !(await c.account(index)).positions.length, 'the close'); ok('position closed with a reduce-only order');
const big = await again.fill(plan(m, { side: 'long', type: 'market', size: String(1e6 / m.mark * 10), slippage: 5 }, await c.book(id))); assert.equal(big.filled, 0); ok('an order beyond the margin is reported as not filled');
await assert.rejects(again.order(plan(m, { side: 'long', type: 'limit', size: '100', price: low }, book)), /not enough margin/); ok('a limit order beyond the margin is refused');
await assert.rejects(again.resume({ ...key, key: generatePrivateKey().slice(2) })); ok('a key that is not registered is refused');
process.exit(0);
