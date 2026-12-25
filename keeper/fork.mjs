// Starts everything against a throwaway local copy of Robinhood Chain, so orders can be tried in the browser
// without real funds: anvil, the order contract, the keeper, and the site with a built-in test wallet.
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWalletClient, http, parseEther, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const root = path.join(import.meta.dirname, '..'), PORT = process.env.PORT || '4666', NODE = 8597, KEEPER = '8596';
const LOCAL = `http://127.0.0.1:${NODE}`, UPSTREAM = process.env.RPC_URL || 'https://robinhood.drpc.org';
const children = [], run = (cmd, args, env = {}) => { const c = spawn(cmd, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } }); c.on('error', (e) => { console.error(e.message); process.exit(1); }); c.on('exit', () => process.exit(1)); children.push(c); };
process.on('exit', () => children.forEach((c) => c.kill()));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(0));

const artifact = JSON.parse(readFileSync(path.join(root, '.forge/out/PonspanOrders.sol/PonspanOrders.json'))); // from `forge build`
run(process.env.ANVIL || 'anvil', ['--fork-url', UPSTREAM, '--port', String(NODE), '--host', '127.0.0.1', '--block-time', '1', '--accounts', '1', '--balance', '5', '--mnemonic-random', '--disable-min-priority-fee', '--silent']);
process.env.RPC_URL = LOCAL;
const { client } = await import('../server/pons.js');
for (let i = 0; ; i++) { try { await client.getChainId(); break; } catch (e) { if (i > 60) throw e; await new Promise((r) => setTimeout(r, 250)); } }

const keeperKey = generatePrivateKey(), account = privateKeyToAccount(keeperKey);
await client.request({ method: 'anvil_setBalance', params: [account.address, toHex(parseEther('1'))] });
const hash = await createWalletClient({ account, chain: client.chain, transport: http(LOCAL) }).deployContract({
  abi: artifact.abi, bytecode: artifact.bytecode.object, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n,
  args: ['0x8366a39CC670B4001A1121B8F6A443A643e40951', '0x000000000022D473030F116dDEE9F6B43aC78BA3', '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73'],
});
const { contractAddress } = await client.waitForTransactionReceipt({ hash });
const env = { RPC_URL: LOCAL, ORDERS_ADDRESS: contractAddress, KEEPER_TOKEN: randomBytes(32).toString('hex') };
run(process.execPath, ['keeper/index.js'], { ...env, KEEPER_KEY: keeperKey, KEEPER_PORT: KEEPER, KEEPER_DATA: path.join(mkdtempSync(path.join(os.tmpdir(), 'ponspan-fork-')), 'orders.json') });
run(process.execPath, ['server/index.js'], { ...env, KEEPER_URL: `http://127.0.0.1:${KEEPER}`, PORT, PONSPAN_FORK: '1', LIGHTER_API: 'https://api.rh-testnet.lighter.xyz/api/v1' });
