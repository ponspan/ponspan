// End-to-end check on a throwaway local copy of Robinhood Chain (anvil). Nothing reaches the real chain:
// keys are generated here, balances are set by anvil, and every transaction goes to 127.0.0.1.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestClient, createWalletClient, erc20Abi, http, maxUint256, parseAbi, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const PORT = 8599, LOCAL = `http://127.0.0.1:${PORT}`, UPSTREAM = process.env.RPC_URL || 'https://robinhood.drpc.org';
process.env.RPC_URL = LOCAL;
const anvilBin = process.env.ANVIL || 'anvil';
const root = path.join(import.meta.dirname, '..');
const anvil = spawn(anvilBin, ['--fork-url', UPSTREAM, '--port', String(PORT), '--host', '127.0.0.1', '--silent', '--disable-min-priority-fee'], { stdio: 'inherit' });
anvil.on('error', () => { console.error('anvil was not found. Install Foundry or set ANVIL.'); process.exit(1); });
const children = [anvil];
process.on('exit', () => children.forEach((c) => c.kill()));

const { client, quoterAbi, QUOTER } = await import('../server/pons.js');
const { createKeeper } = await import('./keeper.js');
const { openStore } = await import('./store.js');
const { WETH, ordersAbi, toJson, typedData } = await import('./orders.js');
for (let i = 0; ; i++) { try { await client.getChainId(); break; } catch (e) { if (i > 40) throw e; await new Promise((r) => setTimeout(r, 250)); } }

const FEES = { maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n }; // anvil suggests a 1 gwei tip that the real chain does not
const chain = client.chain, transport = http(LOCAL, { timeout: 60000 });
const node = createTestClient({ mode: 'anvil', chain, transport });
const [makerKey, keeperKey, deployKey] = [generatePrivateKey(), generatePrivateKey(), generatePrivateKey()];
const [maker, bot, deployer] = [makerKey, keeperKey, deployKey].map((k) => createWalletClient({ account: privateKeyToAccount(k), chain, transport }));
for (const w of [maker, bot, deployer]) await node.setBalance({ address: w.account.address, value: parseEther('5') });
const done = async (hash) => { const r = await client.waitForTransactionReceipt({ hash }); assert.equal(r.status, 'success'); return r; };
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3', PM = '0x8366a39CC670B4001A1121B8F6A443A643e40951';
const permit2Abi = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);
const bal = (token, who = maker) => client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who.account.address] });
const now = async () => Number((await client.getBlock()).timestamp);
const ok = (m) => console.log(`ok  ${m}`);

const artifact = JSON.parse(readFileSync(path.join(root, '.forge/out/PonspanOrders.sol/PonspanOrders.json')));
const { contractAddress: contract } = await done(await deployer.deployContract({ ...FEES, abi: artifact.abi, bytecode: artifact.bytecode.object, args: [PM, PERMIT2, WETH] }));
const TOKEN = '0x51250b135174ca09450ec01c4aff73cf69dbb590';
const pool = { currency0: '0x0000000000000000000000000000000000000000', currency1: TOKEN, fee: 0, tickSpacing: 200, hooks: '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044' };
await done(await maker.writeContract({ ...FEES, address: WETH, abi: parseAbi(['function deposit() payable']), functionName: 'deposit', value: parseEther('2') }));
const allow = async (token, spender = PERMIT2) => {
  await done(await maker.writeContract({ ...FEES, address: token, abi: erc20Abi, functionName: 'approve', args: [spender, maxUint256] }));
  await done(await maker.writeContract({ ...FEES, address: PERMIT2, abi: permit2Abi, functionName: 'approve', args: [token, contract, 2n ** 160n - 1n, 2 ** 40] }));
};
await allow(WETH);

process.on('uncaughtExceptionMonitor', () => console.log(lines.join('\n'), openStore(file).all().map((r) => r.note)));
const lines = [], file = path.join(mkdtempSync(path.join(os.tmpdir(), 'ponspan-e2e-')), 'orders.json');
const boot = () => createKeeper({ contract, store: openStore(file), wallet: bot, log: (l) => lines.push(l) });
let keeper = boot(), salt = 0n;
const record = (hash) => openStore(file).get(hash);
const quote = async (zeroForOne, exactAmount) => (await client.simulateContract({ address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ poolKey: pool, zeroForOne, exactAmount, hookData: '0x' }] })).result[0];
async function make(over) {
  const t = await now(), fee = 30_000_000_000_000n;
  return { maker: maker.account.address, pool, zeroForOne: true, amountIn: parseEther('0.05'), minOut: 1n, slices: 1, interval: 0, start: t, deadline: t + 86400, fee, feeOnInput: true, executor: bot.account.address, epoch: 0n, salt: ++salt, ...over };
}
const place = async (o) => keeper.submit(JSON.parse(toJson(o)), await maker.signTypedData(typedData(o, contract)));
const skip = async (s) => { await node.increaseTime({ seconds: s }); await node.mine({ blocks: 1 }); };

// 1. A limit buy waits above the market, then fills once the price falls.
{
  const o = await make(), q = await quote(true, o.amountIn - o.fee);
  o.minOut = (q * 101n) / 100n; // wants 1% more tokens than the market gives
  const hash = await place(o), before = await bal(TOKEN);
  await keeper.tick();
  assert.equal(record(hash).status, 'open'); assert.equal(record(hash).note, 'Waiting for the price.'); assert.equal(await bal(TOKEN), before);
  ok('limit buy waits while the price is above the limit');
  // Someone else sells a large amount, which pushes the price down.
  await node.impersonateAccount({ address: PM }); await node.setBalance({ address: PM, value: (await client.getBalance({ address: PM })) + parseEther('1') });
  const dump = (await client.readContract({ address: TOKEN, abi: erc20Abi, functionName: 'balanceOf', args: [PM] })) / 20n;
  const pmWallet = createWalletClient({ account: PM, chain, transport });
  await done(await pmWallet.writeContract({ ...FEES, address: TOKEN, abi: erc20Abi, functionName: 'transfer', args: [maker.account.address, dump] }));
  await allow(TOKEN);
  const seller = await make({ zeroForOne: false, amountIn: dump, feeOnInput: false, minOut: 1n });
  const sellHash = await place(seller), eth0 = await bal(WETH);
  // The buy is checked first, so the sell fills on this pass and the buy on the next.
  await keeper.tick();
  assert.equal(record(sellHash).status, 'open'); assert.equal(record(sellHash).filled, 1);
  assert.ok((await bal(WETH)) > eth0); ok('limit sell fills and pays WETH');
  const t0 = await bal(TOKEN);
  await keeper.tick();
  assert.equal(record(sellHash).status, 'filled');
  assert.ok((await bal(TOKEN)) - t0 >= o.minOut, 'paid at least the limit');
  assert.equal(record(hash).filled, 1); ok('limit buy fills after the price drops, at or better than the limit');
}

// 2. TWAP fills on schedule and survives a restart half way.
{
  const o = await make({ amountIn: parseEther('0.03') + 1n, slices: 3, interval: 60 });
  o.minOut = ((await quote(true, o.amountIn)) * 9n) / 10n;
  const hash = await place(o), w0 = await bal(WETH), t0 = await bal(TOKEN);
  await keeper.tick(); await keeper.tick();
  assert.equal(record(hash).filled, 1); ok('TWAP sends one slice and then waits');
  keeper = boot(); await skip(61); await keeper.tick();
  assert.equal(record(hash).filled, 2); ok('TWAP continues after a keeper restart');
  await skip(61); await keeper.tick(); await keeper.tick();
  assert.equal(record(hash).status, 'filled'); assert.equal(record(hash).fills.length, 3);
  assert.equal(w0 - (await bal(WETH)), o.amountIn); assert.ok((await bal(TOKEN)) - t0 >= o.minOut);
  ok('TWAP spends exactly the signed total');
}

// 3. Cancelling on chain stops the keeper.
{
  const o = await make({ slices: 2, interval: 60, amountIn: parseEther('0.02') }), hash = await place(o);
  await keeper.tick();
  await done(await maker.writeContract({ ...FEES, address: contract, abi: ordersAbi, functionName: 'cancel', args: [o] }));
  const w = await bal(WETH); await skip(61); await keeper.tick();
  assert.equal(record(hash).status, 'cancelled'); assert.equal(await bal(WETH), w); ok('a cancelled order stops');
}

// 4. Intake refuses what it should.
{
  const o = await make(), signature = await maker.signTypedData(typedData(o, contract));
  await assert.rejects(keeper.submit(JSON.parse(toJson({ ...o, minOut: 2n })), signature), /signature/);
  await assert.rejects(place({ ...o, pool: { ...pool, hooks: '0x0000000000000000000000000000000000000001' } }), /not a Pons pool/);
  await assert.rejects(place({ ...o, executor: maker.account.address }), /executor/);
  ok('forged, foreign-pool and wrong-executor orders are refused');
}

// 5. A wallet that cannot pay costs no gas and does not block others.
{
  await assert.rejects(place(await make({ amountIn: parseEther('50') })), /does not cover/);
  // Funded when it is placed, empty by the second slice.
  const poor = await make({ amountIn: (await bal(WETH)) * 3n / 2n, slices: 2, interval: 60 }), fine = await make({ amountIn: parseEther('0.01'), start: (await now()) + 61 });
  const a = await place(poor), b = await place(fine); await keeper.tick(); await skip(62);
  const gas = await client.getTransactionCount({ address: bot.account.address });
  await keeper.tick();
  assert.match(record(a).note, /balance/); assert.equal(record(b).filled, 1);
  assert.equal(await client.getTransactionCount({ address: bot.account.address }), gas + 1); ok('an unfunded order costs nothing and blocks nobody');
}

// 5b. A wallet that pulls its approval right before each fill costs the keeper a bounded amount of gas.
{
  const store = openStore(`${file}.griefer`), k = createKeeper({ contract, store, wallet: bot, log: (l) => lines.push(l), maxReverts: 2, receiptTimeout: 6000 });
  const o = await make({ amountIn: parseEther('0.01') }), hash = await k.submit(JSON.parse(toJson(o)), await maker.signTypedData(typedData(o, contract)));
  const revoke = (amount) => maker.writeContract({ maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n, address: PERMIT2, abi: permit2Abi, functionName: 'approve', args: [WETH, contract, amount, 2 ** 40] });
  // The balance check runs against the approval; storage is changed under the transaction while it waits.
  for (let i = 1; i <= 2; i++) {
    await node.setAutomine(false);
    const pass = k.tick(); // sends, then waits for a receipt
    for (let n = 0; n < 60 && !(await node.getTxpoolStatus()).pending; n++) await new Promise((r) => setTimeout(r, 100));
    const [slotTx] = [await revoke(0n)];
    const pool_ = (await node.getTxpoolContent()).pending, mine = Object.entries(pool_).find(([a]) => a.toLowerCase() === bot.account.address.toLowerCase());
    const raw = Object.values(mine[1])[0]; await node.dropTransaction({ hash: raw.hash });
    await node.mine({ blocks: 1 }); await client.waitForTransactionReceipt({ hash: slotTx });
    await client.sendRawTransaction({ serializedTransaction: k.lastRaw() }); await node.mine({ blocks: 1 });
    await node.setAutomine(true); await pass;
    assert.equal(store.get(hash).reverts, i);
    await done(await revoke(2n ** 160n - 1n)); await skip(700);
  }
  assert.equal(store.get(hash).status, 'stopped');
  await assert.rejects(k.submit(JSON.parse(toJson({ ...o, salt: 999n })), await maker.signTypedData(typedData({ ...o, salt: 999n }, contract))), /failed on chain/);
  ok('a wallet that keeps making fills fail is dropped');
}

// 5c. Earned fees become gas money, and filling carries on afterwards.
{
  const eth = () => client.getBalance({ address: bot.account.address }), count = () => client.getTransactionCount({ address: bot.account.address });
  const fees = await bal(WETH, bot), n = await count(), e0 = await eth();
  await createKeeper({ contract, store: openStore(file), wallet: bot, log: (l) => lines.push(l), collectFrom: fees + 1n }).collect();
  assert.equal(await count(), n); ok('small fees are left alone');
  await keeper.collect();
  assert.ok(fees > 0n); assert.equal(await bal(WETH, bot), 0n); assert.equal(await count(), n + 1);
  const gained = (await eth()) - e0; assert.ok(gained > (fees * 9n) / 10n && gained <= fees); ok(`fees are turned into ETH (${fees} wei, ${fees - gained} on gas)`);
  await keeper.collect(); assert.equal(await count(), n + 1); ok('nothing is sent when there is nothing to collect');
  const hash = await place(await make({ amountIn: parseEther('0.01') })); await keeper.tick();
  assert.equal(record(hash).filled, 1); ok('orders still fill after collecting');
}

for (const t of [WETH, TOKEN]) assert.equal(await client.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [contract] }), 0n);
assert.equal(await client.getBalance({ address: contract }), 0n); ok('the contract holds nothing at the end');

// 6. The real process, set up as on a public host: token, HTTP intake, loop, fill, clean stop.
{
  await done(await bot.writeContract({ ...FEES, address: WETH, abi: parseAbi(['function deposit() payable']), functionName: 'deposit', value: parseEther('0.001') }));
  const token = 'e2e-'.repeat(12), authorization = `Bearer ${token}`;
  const p = spawn(process.execPath, [path.join(root, 'keeper/index.js')], { env: { ...process.env, RPC_URL: LOCAL, ORDERS_ADDRESS: contract, KEEPER_KEY: keeperKey, KEEPER_TOKEN: token, KEEPER_PORT: '8598', KEEPER_EVERY_MS: '500', KEEPER_DATA: `${file}.live` }, stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(p); await new Promise((r) => p.stdout.once('data', r));
  const o = await make({ amountIn: parseEther('0.01') }), url = 'http://127.0.0.1:8598/orders';
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { host: 'localhost' }]) for (const u of [`${url}?maker=${o.maker}`, url.replace('orders', 'info')]) assert.equal((await fetch(u, { headers })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await fetch(url.replace('orders', 'health'))).status, 200); ok('a hosted keeper answers nobody without the token, except for its health');
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization }, body: toJson({ order: o, signature: await maker.signTypedData(typedData(o, contract)) }) });
  assert.equal(res.status, 200, await res.clone().text());
  let mine; for (let i = 0; i < 60 && mine?.status !== 'filled'; i++) { await new Promise((r) => setTimeout(r, 500)); [mine] = await (await fetch(`${url}?maker=${o.maker}`, { headers: { authorization } })).json(); }
  assert.equal(mine.status, 'filled'); assert.equal(mine.signature, undefined); ok('the keeper process takes an order over HTTP and fills it');
  assert.equal((await fetch(url.replace('orders', 'health/gas'))).status, 200);
  assert.ok((await bal(WETH, bot)) < parseEther('0.00015')); ok('the keeper process collects its fees by itself');
  p.kill('SIGTERM'); assert.equal(await new Promise((r) => p.once('exit', r)), 0); ok('the keeper finishes its pass and stops cleanly');
}
const gasUsed = parseEther('5') - (await client.getBalance({ address: bot.account.address }));
console.log(`\nAll good. The keeper is ${gasUsed} wei of ETH down after everything, and holds ${await bal(WETH, bot)} wei of WETH.`);
process.exit(0);
