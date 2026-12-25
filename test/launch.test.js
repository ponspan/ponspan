import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, numberToHex, parseAbi } from 'viem';
import { checkLaunch, encodeLaunch, FACTORY } from '../public/guard.js';
import { build } from '../server/launch.js';

const abi = parseAbi([
  'struct Socials { string twitter; string telegram; string discord; string website; string farcaster; }',
  'struct TokenParams { string name; string symbol; string logo; string description; Socials socials; address creatorFeeRecipient; uint16 creatorTaxBps; bool buybackEnabled; bytes32 expectedEconomics; bytes32 salt; }',
  'function launchTokenInstant(TokenParams params, uint256 launchConfigId, address pairToken, uint256 devBuyQuote, uint256 minDevBuyOut) payable returns (address token, uint256 positionId)',
]);
const ZERO = `0x${'0'.repeat(40)}`, economics = `0x${'ab'.repeat(32)}`, FEE = 5n * 10n ** 14n;
const base = { name: 'Ponspan Test', symbol: 'PSPAN', logo: 'https://example.com/logo.png', description: '', twitter: '', website: '', pair: ZERO, taxBps: 0, buyback: false, buy: '0', salt: `0x${'cd'.repeat(32)}`, account: '0x51250b135174ca09450ec01c4aff73cf69dbb590' };
const viem = (t) => encodeFunctionData({ abi, functionName: 'launchTokenInstant', args: [{ name: t.name, symbol: t.symbol, logo: t.logo, description: t.description, socials: { twitter: t.twitter, telegram: '', discord: '', website: t.website, farcaster: '' }, creatorFeeRecipient: t.account, creatorTaxBps: t.taxBps, buybackEnabled: t.buyback, expectedEconomics: economics, salt: t.salt }, 0n, t.pair, BigInt(t.buy), 0n] });
const full = { ...base, name: 'Паричка 火', description: 'x'.repeat(33) + ' é', twitter: 'https://x.com/usePonspan', website: 'https://ponspan.com', pair: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', taxBps: 250, buyback: true };

test('the browser writes the same launch call as viem', () => {
  for (const t of [base, full, { ...base, buy: '12345', description: 'y'.repeat(64) }, { ...base, description: 'z'.repeat(32) }]) assert.equal(encodeLaunch(t, economics), viem(t));
});
test('a launch that differs from the form is refused', () => {
  const wire = (t, over = {}) => ({ economics, tx: { to: FACTORY, value: numberToHex(FEE + BigInt(t.buy)), data: viem(t), ...over } }), no = (b, t, fee = FEE) => assert.throws(() => checkLaunch(b, t, fee), /does not match/);
  checkLaunch(wire(base), base, FEE); checkLaunch(wire(full), full, FEE);
  for (const change of [{ account: '0x00000000000000000000000000000000000000ee' }, { name: 'Other' }, { symbol: 'X' }, { logo: 'https://evil.example/x.png' }, { taxBps: 1000 }, { buyback: true }, { pair: full.pair }, { salt: economics }, { website: 'https://evil.example' }]) no(wire({ ...base, ...change }), base);
  no(wire(base, { to: ZERO }), base); no(wire(base, { value: numberToHex(FEE + 1n) }), base); no({ tx: wire(base).tx }, base); no(wire(base), base, 0n);
  no(wire(base, { value: numberToHex(10n ** 17n) }), base, 10n ** 17n); // a fee far above what Pons charges
});
test('the server refuses bad launch details before it asks the chain', async () => {
  for (const bad of [{ logo: 'http://a.b/c.png' }, { logo: `https://a.b/${'c'.repeat(512)}` }, { name: ' ' }, { taxBps: 1001 }, { taxBps: 1.5 }, { buy: '-1' }, { buy: String(10n ** 20n) }, { buy: '5', pair: full.pair }, { salt: '0x1' }, { account: 'x' }, { website: 'javascript:alert(1)' }]) await assert.rejects(build({ ...base, ...bad }), (e) => e.status === 400, JSON.stringify(bad));
  await assert.rejects(build(null), (e) => e.status === 400);
});
