import test from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS, createLimiter, visitor } from '../server/limit.js';

test('a visitor is stopped at the limit, others are not, and the next minute is free', () => {
  let t = 0; const wait = createLimiter(() => t);
  for (let i = 0; i < LIMITS.write; i++) assert.equal(wait('1.1.1.1', 'write'), 0);
  t = 20_000;
  assert.equal(wait('1.1.1.1', 'write'), 40);
  assert.equal(wait('1.1.1.1', 'read'), 0); assert.equal(wait('2.2.2.2', 'write'), 0);
  t = 60_000; assert.equal(wait('1.1.1.1', 'write'), 0);
});
test('addresses in one IPv6 network count as one visitor', () => {
  assert.equal(visitor('2001:db8:1:2:3:4:5:6'), visitor('2001:0db8:1:2::9'));
  assert.notEqual(visitor('2001:db8:1:2::1'), visitor('2001:db8:1:3::1'));
  assert.equal(visitor('::1'), '0:0:0:0'); assert.equal(visitor('::ffff:1.2.3.4'), '::ffff:1.2.3.4'); assert.equal(visitor(undefined), '');
});
