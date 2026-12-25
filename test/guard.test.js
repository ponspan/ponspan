import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, erc20Abi, numberToHex, parseAbi } from 'viem';
import { checkFundingStep, checkSwapStep, toRaw } from '../public/guard.js';
import { PERMIT2, ROUTER, buildApprove, buildPermit, buildSwap } from '../server/swap.js';
import { WETH } from '../keeper/orders.js';
import { localOnly } from '../server/index.js';

const ZERO = '0x0000000000000000000000000000000000000000', TOKEN = '0x51250b135174ca09450ec01c4aff73cf69dbb590', EVIL = '0x00000000000000000000000000000000000000ee';
const key = { currency0: ZERO, currency1: TOKEN, fee: 0, tickSpacing: 200, hooks: '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044' };
const wire = (kind, tx) => ({ kind, tx: { ...tx, value: numberToHex(tx.value) } });
const buy = wire('swap', buildSwap({ key, zeroForOne: true, input: ZERO, output: TOKEN }, 1000n, 77n, 5n));
const sell = wire('swap', buildSwap({ key, zeroForOne: false, input: TOKEN, output: ZERO }, 1000n, 77n, 5n));
const buying = { spend: WETH, get: TOKEN, amountIn: 1000n, minOut: 77n }, selling = { spend: TOKEN, get: WETH, amountIn: 1000n, minOut: 77n };

test('the guard passes what the server really builds', () => {
  checkSwapStep(buy, buying); checkSwapStep(sell, selling); checkSwapStep(buy, { ...buying, spend: ZERO });
  checkSwapStep(wire('approve', buildApprove(TOKEN, 5000n)), selling);
  checkSwapStep(wire('permit', buildPermit(TOKEN, 1000n, 99)), selling);
});
test('changing any word of a swap is refused, apart from the deadline and pool settings', () => {
  const free = new Set([2, 20, 21, 22]); // deadline, pool fee, tick spacing, hook: a wrong pool still has to pay minOut
  for (const [step, terms] of [[buy, buying], [sell, selling]]) for (let i = 0; i < 35; i++) {
    const at = 10 + i * 64, d = step.tx.data, bad = d.slice(0, at + 63) + (d[at + 63] === '1' ? '2' : '1') + d.slice(at + 64);
    const run = () => checkSwapStep({ kind: 'swap', tx: { ...step.tx, data: bad } }, terms);
    if (free.has(i)) run(); else assert.throws(run, /does not match/, `word ${i}`);
  }
});
test('other targets, amounts and spenders are refused', () => {
  const no = (s, t) => assert.throws(() => checkSwapStep(s, t), /does not match/);
  no({ kind: 'swap', tx: { ...buy.tx, to: EVIL } }, buying);
  no({ kind: 'swap', tx: { ...buy.tx, value: '0x3e9' } }, buying);
  no({ kind: 'swap', tx: { ...sell.tx, value: '0x1' } }, selling);
  no({ kind: 'swap', tx: { ...buy.tx, data: `${buy.tx.data}${'0'.repeat(64)}` } }, buying);
  no(buy, { ...buying, minOut: 78n }); no(sell, buying);
  no(wire('permit', buildPermit(TOKEN, 1000n, 99, EVIL)), selling);
  no(wire('permit', buildPermit(TOKEN, 1001n, 99)), selling);
  no(wire('approve', { ...buildApprove(TOKEN, 1n), to: WETH }), selling);
  no(wire('approve', { to: TOKEN, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [EVIL, 1n] }) }), selling);
  no(wire('approve', { to: TOKEN, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [PERMIT2, 1n] }) }), selling);
  no({ kind: 'other', tx: buy.tx }, buying); no({ kind: 'swap', tx: null }, buying);
  assert.ok(ROUTER);
});
test('order funding may only wrap, or approve the order contract', () => {
  const contract = '0x00000000000000000000000000000000000000cc', wrap = { to: WETH, value: 5n, data: encodeFunctionData({ abi: parseAbi(['function deposit() payable']) }) };
  checkFundingStep(wire('wrap', wrap), { token: WETH, contract });
  checkFundingStep(wire('permit', buildPermit(TOKEN, 9n, 1, contract)), { token: TOKEN, contract });
  assert.throws(() => checkFundingStep(wire('wrap', { ...wrap, to: EVIL }), { token: WETH, contract }));
  assert.throws(() => checkFundingStep(wire('permit', buildPermit(TOKEN, 9n, 1, EVIL)), { token: TOKEN, contract }));
});
test('typed amounts convert without rounding', () => {
  assert.equal(toRaw('0.1', 18), 10n ** 17n); assert.equal(toRaw('123456789.123456789123456789', 18), 123456789123456789123456789n);
  assert.equal(toRaw('5', 6), 5000000n); assert.equal(toRaw('1.', 6), 1000000n);
});
test('a local copy answers local host names only', () => {
  const codes = (host) => { let code; localOnly({ headers: { host }, method: 'GET', url: '/api/live' }, { writeHead(c) { code = c; return this; }, end() {} }); return code; };
  assert.equal(codes('evil.example:4663'), 421); assert.equal(codes('localhost.evil.example'), 421); assert.equal(codes(undefined), 421);
  assert.notEqual(codes('localhost:4663'), 421); assert.notEqual(codes('127.0.0.1:4663'), 421);
});
