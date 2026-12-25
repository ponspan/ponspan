// Launching a token straight from the visitor's wallet, through the Pons v3 factory. The server builds and simulates
// the transaction; the wallet signs it, pays the launch fee and becomes the creator. Docs: docs.ponsfamily.com/v3/launching
import { encodeFunctionData, isAddress, parseAbi, parseEventLogs, zeroAddress } from 'viem';
import { client, FACTORY_V3 } from './pons.js';

const abi = parseAbi([
  'struct Socials { string twitter; string telegram; string discord; string website; string farcaster; }',
  'struct TokenParams { string name; string symbol; string logo; string description; Socials socials; address creatorFeeRecipient; uint16 creatorTaxBps; bool buybackEnabled; bytes32 expectedEconomics; bytes32 salt; }',
  'function launchTokenInstant(TokenParams params, uint256 launchConfigId, address pairToken, uint256 devBuyQuote, uint256 minDevBuyOut) payable returns (address token, uint256 positionId)',
  'function previewLaunchEconomics(uint256 launchConfigId, address pairToken) view returns (bytes32)',
  'function launchFee() view returns (uint256)',
  'function canLaunch(address launcher) view returns (bool)',
  'event TokenLaunchedInstant(address indexed token, address indexed deployer, address indexed pairToken, uint256 launchConfigId, uint256 positionId, int24 startTick)',
  'error LaunchFeeNotPaid()', 'error NotWhitelisted()', 'error PairTokenNotApproved()', 'error LaunchEconomicsMismatch()', 'error CreatorTaxTooHigh()', 'error CombinedFeeTooHigh()', 'error InvalidTokenParams()', 'error MetadataTooLong()', 'error LaunchConfigDisabled()',
]);
const CONFIG = 0n, MAX_BUY = 10n ** 19n; // an opening buy above 10 ETH is almost certainly a typo
const fail = (status, message) => Object.assign(new Error(message), { status });
const read = (functionName, args = []) => client.readContract({ address: FACTORY_V3, abi, functionName, args });
const bytes = (s) => new TextEncoder().encode(s).length;
const SAY = {
  LaunchFeeNotPaid: 'The launch fee just changed. Review the launch again.', LaunchEconomicsMismatch: 'Pons just changed its launch terms. Review the launch again.',
  NotWhitelisted: 'Pons has paused launches for now.', PairTokenNotApproved: 'Pons no longer accepts that pair. Choose another.', CreatorTaxTooHigh: 'That creator tax is above the limit Pons allows.', CombinedFeeTooHigh: 'That creator tax is above the limit Pons allows.', MetadataTooLong: 'One of the texts is too long.',
};

export const fee = async () => String(await read('launchFee'));

function check(b) {
  const text = (v, max, label) => { if (typeof v !== 'string' || bytes(v) > max) throw fail(400, `${label} is too long.`); return v; };
  const link = (v, max, label) => { if (text(v, max, label) && !/^https:\/\/[^\s"<>]+$/.test(v)) throw fail(400, `${label} has to be an https link.`); return v; };
  const p = { name: text(b.name, 64, 'The name'), symbol: text(b.symbol, 16, 'The symbol'), logo: link(b.logo, 512, 'The logo'), description: text(b.description, 2048, 'The description'), website: link(b.website, 256, 'The website'), twitter: link(b.twitter, 256, 'The X link') };
  if (!p.name.trim() || !p.symbol.trim()) throw fail(400, 'Give the token a name and a symbol.');
  if (!isAddress(b.account ?? '') || !isAddress(b.pair ?? '')) throw fail(400, 'A wallet and a pair are required.');
  if (!Number.isInteger(b.taxBps) || b.taxBps < 0 || b.taxBps > 1000) throw fail(400, 'Creator tax goes from 0 to 10%.');
  if (!/^0x[0-9a-f]{64}$/.test(b.salt ?? '')) throw fail(400, 'The launch id is missing.');
  if (!/^\d{1,20}$/.test(b.buy ?? '') || BigInt(b.buy) > MAX_BUY) throw fail(400, 'The opening buy goes up to 10 ETH.');
  if (BigInt(b.buy) && b.pair !== zeroAddress) throw fail(400, 'An opening buy needs an ETH pair.');
  return { ...p, account: b.account, pair: b.pair, taxBps: b.taxBps, buyback: b.buyback === true, salt: b.salt, buy: BigInt(b.buy) };
}

/** One launch transaction, simulated from the wallet that will send it. */
export async function build(body) {
  const p = check(body ?? {});
  const [launchFee, open, economics] = await Promise.all([read('launchFee'), read('canLaunch', [p.account]), read('previewLaunchEconomics', [CONFIG, p.pair]).catch(() => { throw fail(422, SAY.PairTokenNotApproved); })]);
  if (!open) throw fail(422, SAY.NotWhitelisted);
  const args = [{
    name: p.name, symbol: p.symbol, logo: p.logo, description: p.description, socials: { twitter: p.twitter, telegram: '', discord: '', website: p.website, farcaster: '' },
    creatorFeeRecipient: p.account, creatorTaxBps: p.taxBps, buybackEnabled: p.buyback, expectedEconomics: economics, salt: p.salt,
  }, CONFIG, p.pair, p.buy, 0n];
  const call = { address: FACTORY_V3, abi, functionName: 'launchTokenInstant', args, value: launchFee + p.buy, account: p.account };
  const { result } = await client.simulateContract(call).catch((e) => {
    const name = e.walk?.((x) => x.name === 'ContractFunctionRevertedError')?.data?.errorName, text = `${e.shortMessage} ${e.details} ${e.message}`;
    if (/insufficient funds|exceeds the balance/i.test(text)) throw fail(422, 'Not enough ETH for the launch fee, the opening buy and gas.');
    throw name || /revert/i.test(text) ? fail(422, SAY[name] ?? 'Pons would refuse this launch, so nothing was sent.') : fail(503, 'The chain did not answer. Try again.');
  });
  return { fee: String(launchFee), economics, token: result[0], tx: { to: FACTORY_V3, value: launchFee + p.buy, data: encodeFunctionData({ abi, functionName: 'launchTokenInstant', args }) } };
}

/** What a launch transaction created, once it is on chain. */
export async function created(hash) {
  const r = await client.getTransactionReceipt({ hash }).catch((e) => { if (e.name === 'TransactionReceiptNotFoundError') return null; throw e; });
  if (!r) return { status: 'pending' };
  if (r.status !== 'success') return { status: 'failed' };
  const [log] = parseEventLogs({ abi, eventName: 'TokenLaunchedInstant', logs: r.logs }).filter((l) => l.address.toLowerCase() === FACTORY_V3.toLowerCase());
  return log ? { status: 'success', token: log.args.token } : { status: 'failed' };
}
