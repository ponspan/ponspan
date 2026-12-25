import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodeFunctionData, erc20Abi, parseAbi } from 'viem';
import { encodeApprove, encodeDeposit, LIGHTER, USDG } from '../public/guard.js';
import { plan, units, fromUnits } from '../public/perps-client.js';
import { csp } from '../server/index.js';
import * as pons from '../server/pons.js';
import * as swap from '../server/swap.js';

const m = { id: 0, symbol: 'ETH', sizeDecimals: 4, priceDecimals: 2, minBase: '0.0050', minQuote: '10.000000' }, book = { ask: '1578.33', bid: '1578.21' };
test('margin transactions match viem and the server addresses', () => {
  const me = '0x51250b135174ca09450ec01c4aff73cf69dbb590';
  assert.equal(encodeApprove(LIGHTER, 5n), encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [LIGHTER, 5n] }));
  assert.equal(encodeDeposit(me, 1234567n), encodeFunctionData({ abi: parseAbi(['function deposit(address,uint16,uint8,uint256) payable']), args: [me, 3, 0, 1234567n] }));
  assert.equal(LIGHTER, swap.LIGHTER.toLowerCase()); assert.equal(USDG, pons.USDG.toLowerCase());
});
test('sizes and prices convert exactly and never round past the slippage', () => {
  assert.equal(units('0.0158', 4), 158n); assert.equal(units('1.99999', 2), 199n); assert.equal(units('50000', 1), 500000n); assert.equal(units('3', 0), 3n);
  for (const bad of ['', '-1', '1e5', 'NaN', '1,5']) assert.throws(() => units(bad, 2));
  assert.equal(fromUnits(158n, 4), '0.0158'); assert.equal(fromUnits(10000n, 4), '1'); assert.equal(fromUnits(7n, 0), '7');
  const long = plan(m, { side: 'long', type: 'market', size: '0.02', slippage: 1 }, book), short = plan(m, { side: 'short', type: 'market', size: '0.02', slippage: 1 }, book);
  assert.ok(long.worst <= 1578.33 * 1.01 && long.worst > 1578.33); assert.ok(short.worst >= 1578.21 * 0.99 && short.worst < 1578.21); assert.equal(long.isAsk, 0); assert.equal(short.isAsk, 1);
  const limit = plan(m, { side: 'long', type: 'limit', size: '1', price: '1400.129' }, book); assert.equal(limit.price, '140012'); assert.equal(limit.market_order, false); assert.equal(limit.value, 1400.12);
});
test('orders that Lighter would not take are stopped here', () => {
  const no = (o, re, b = book) => assert.throws(() => plan(m, { side: 'long', type: 'market', size: '1', slippage: 1, ...o }, b), re);
  no({ size: '0.004' }, /smallest/); no({ size: '0.006' }, /smallest/); no({ size: '0' }, /smallest/); no({ slippage: 11 }, /slippage/); no({ slippage: NaN }, /slippage/); no({}, /nobody/, {}); no({ type: 'limit', price: '0' }, /outside/); no({ type: 'limit', price: '99999999999' }, /outside/);
  assert.equal(plan(m, { side: 'short', type: 'market', size: '0.0001', slippage: 1, reduceOnly: true }, book).reduceOnly, 1); // a leftover can always be closed
});
test('only the perpetuals page may run the signer and reach Lighter, on every host', () => {
  assert.match(csp('/perps'), /wasm-unsafe-eval.*connect-src 'self' https:\/\/api\.rh\.lighter\.xyz$/); assert.doesNotMatch(csp('/trade'), /wasm|lighter/);
  const { headers } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url))), of = (s) => headers.find((x) => x.source === s).headers.find((x) => x.key === 'content-security-policy').value;
  assert.equal(of('/perps'), csp('/perps')); assert.equal(of('/((?!api/|perps$).*)'), csp('/trade'));
});
