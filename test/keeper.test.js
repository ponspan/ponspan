import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WETH, USDG, assets, checkRules, decide, parseOrder, sliceOf, stateOf, toJson } from '../keeper/orders.js';
import { openStore } from '../keeper/store.js';

const ZERO = '0x0000000000000000000000000000000000000000', TOKEN = '0x51250b135174ca09450ec01c4aff73cf69dbb590', KEEPER = '0x00000000000000000000000000000000000000aa';
const NOW = 1_800_000_000, minFee = { [WETH.toLowerCase()]: 10n, [USDG.toLowerCase()]: 10n };
const order = (over = {}) => parseOrder({
  maker: '0x00000000000000000000000000000000000000bb', pool: { currency0: ZERO, currency1: TOKEN, fee: 0, tickSpacing: 200, hooks: ZERO },
  zeroForOne: true, amountIn: '1000', minOut: '500', slices: 3, interval: 60, start: NOW, deadline: NOW + 3600, fee: '10', feeOnInput: true, executor: KEEPER, epoch: '0', salt: '1', ...over,
});
const rules = (o) => checkRules(o, NOW, { executor: KEEPER, minFee });
const fresh = { filled: 0, nextAt: 0, cancelled: false, epoch: 0n };

test('orders survive JSON and reject bad fields', () => {
  assert.deepEqual(parseOrder(JSON.parse(toJson(order()))), order());
  for (const bad of [{ amountIn: '-1' }, { amountIn: 1.5 }, { slices: 65536 }, { amountIn: String(2n ** 128n) }, { maker: '0x1' }, { zeroForOne: 1 }, { pool: null }]) assert.throws(() => order(bad));
});
test('slices add up and minimums round up', () => {
  const s = [0, 1, 2].map((i) => sliceOf(order(), i));
  assert.deepEqual(s.map((x) => x.amountIn), [333n, 333n, 334n]);
  assert.ok(s.reduce((a, x) => a + x.minOut, 0n) >= 500n);
});
test('state follows the chain', () => {
  const o = order();
  assert.equal(stateOf(o, fresh, NOW).due, true);
  assert.equal(stateOf(o, fresh, NOW - 1).waitUntil, NOW);
  assert.equal(stateOf(o, { ...fresh, filled: 1, nextAt: NOW + 60 }, NOW + 59).due, undefined);
  assert.equal(stateOf(o, { ...fresh, filled: 3 }, NOW).status, 'filled');
  assert.equal(stateOf(o, { ...fresh, cancelled: true }, NOW).status, 'cancelled');
  assert.equal(stateOf(o, { ...fresh, epoch: 1n }, NOW).status, 'cancelled');
  assert.equal(stateOf(o, fresh, NOW + 3601).status, 'expired');
});
test('a slice is sent only at or above the signed floor', () => {
  const buy = order(), sell = order({ zeroForOne: false, feeOnInput: false });
  assert.equal(decide(buy, { minOut: 100n }, 99n, 100), null);
  assert.equal(decide(buy, { minOut: 100n }, 100n, 100), 100n);
  assert.equal(decide(buy, { minOut: 100n }, 200n, 100), 198n);
  assert.equal(decide(sell, { minOut: 100n }, 109n, 100), null); // the fee comes off first
  assert.equal(decide(sell, { minOut: 100n }, 110n, 100), 100n);
});
test('intake rules', () => {
  rules(order());
  rules(order({ zeroForOne: false, feeOnInput: false }));
  assert.equal(assets(order()).buying, true);
  for (const bad of [{ executor: ZERO }, { slices: 0 }, { slices: 201 }, { interval: 5 }, { minOut: '0' }, { deadline: NOW + 120 }, { deadline: NOW + 91 * 86400 }, { feeOnInput: false }, { fee: '9' }, { amountIn: '30' },
    { pool: { currency0: KEEPER, currency1: TOKEN, fee: 0, tickSpacing: 200, hooks: ZERO } }]) assert.throws(() => rules(order(bad)), undefined, toJson(bad));
});
test('the store reloads, and refuses a damaged file', () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'ponspan-')), 'orders.json');
  openStore(file).put({ hash: '0x1', order: order(), signature: '0x', status: 'open' });
  assert.deepEqual(openStore(file).get('0x1').order, order());
  writeFileSync(file, '{');
  assert.throws(() => openStore(file));
});
