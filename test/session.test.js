import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

process.env.KEEPER_TOKEN = 'x'.repeat(64);
process.env.RPC_URL = 'http://127.0.0.1:9'; // nothing here may need the chain
const { begin, finish, needSession } = await import('../server/session.js');
const me = privateKeyToAccount(generatePrivateKey()), other = privateKeyToAccount(generatePrivateKey());
const req = (token) => ({ headers: token ? { authorization: `Bearer ${token}` } : {} });
const signed = async (host = 'ponspan.com', by = me, at) => { const s = begin(host, me.address, at); return { account: me.address, at: s.at, signature: await by.signMessage({ message: s.message }) }; };

test('a signature opens only the wallet that made it', async () => {
  const { token } = await finish('ponspan.com', await signed());
  needSession(req(token), me.address); needSession(req(token), me.address.toLowerCase());
  assert.throws(() => needSession(req(token), other.address), { status: 401 });
  assert.throws(() => needSession(req(), me.address), { status: 401 });
});
test('changed, expired and malformed tokens are refused', async () => {
  const { token, until } = await finish('ponspan.com', await signed());
  for (const bad of [token.replace(until, until + 1), `${token}0`, token.slice(0, -1) + (token.endsWith('0') ? '1' : '0'), 'x', `1000000000.${token.split('.')[1]}`]) assert.throws(() => needSession(req(bad), me.address), { status: 401 });
});
test('signatures from another wallet, site or time are refused', async () => {
  const now = Math.floor(Date.now() / 1000), no = (p) => assert.rejects(p, (e) => e.status === 401 || e.status === 400);
  await no(finish('ponspan.com', await signed('ponspan.com', other)));
  await no(finish('ponspan.com', await signed('evil.example')));
  await no(finish('ponspan.com', await signed('ponspan.com', me, now - 301)));
  await no(finish('ponspan.com', await signed('ponspan.com', me, now + 60)));
  for (const b of [{}, { account: 1 }, { ...(await signed()), at: '1' }, { ...(await signed()), signature: '0x' }]) await no(finish('ponspan.com', b));
});
test('setup writes a private file once and prints no secret', () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'ponspan-env-')), 'keeper.env');
  const run = () => spawnSync(process.execPath, ['keeper/env.mjs', me.address], { env: { ...process.env, KEEPER_ENV: file }, encoding: 'utf8' });
  const first = run(), text = readFileSync(file, 'utf8'), [, key] = /KEEPER_KEY=(0x[0-9a-f]{64})/.exec(text), [, token] = /KEEPER_TOKEN=([0-9a-f]{64})/.exec(text);
  assert.equal(first.status, 0); assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(first.stdout.includes(privateKeyToAccount(key).address)); assert.ok(!first.stdout.includes(key) && !first.stdout.includes(token));
  assert.equal(run().status, 1); assert.equal(readFileSync(file, 'utf8'), text);
});
