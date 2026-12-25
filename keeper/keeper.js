// Watches signed orders and sends each slice when it is due and the pool pays enough.
import { encodeFunctionData, erc20Abi, hashTypedData, keccak256, parseAbi, parseEventLogs, recoverTypedDataAddress, zeroAddress } from 'viem';
import { client, FACTORY_V3, HOOKS, QUOTER, STATE_VIEW, factoryAbi, quoterAbi, stateAbi, poolIdOf } from '../server/pons.js';
import { CHAIN_ID, WETH, USDG, assets, checkRules, decide, ordersAbi, parseOrder, sliceOf, stateOf, typedData } from './orders.js';
import { PERMIT2, permit2Abi } from '../server/swap.js';

// Per slice, in the quote asset. Both sit above the gas ceiling below at normal prices.
export const MIN_FEE = { [WETH.toLowerCase()]: 30_000_000_000_000n, [USDG.toLowerCase()]: 100_000n };
const KNOWN_HOOKS = new Set([...HOOKS.v3, ...HOOKS.v2].map((h) => h.toLowerCase()));
const erc1271 = parseAbi(['function isValidSignature(bytes32, bytes) view returns (bytes4)']);
const wethAbi = parseAbi(['function withdraw(uint256 amount)']);
const refuse = (message) => Object.assign(new Error(message), { status: 422 });

export function createKeeper({
  contract, store, wallet = null, log = console.log,
  toleranceBps = 100, maxGasCost = 30_000_000_000_000n, maxOpenPerMaker = 50, maxOpen = 1000, maxReverts = 5, receiptTimeout = 30_000, collectFrom = 150_000_000_000_000n,
}) {
  const executor = wallet?.account.address;
  const retryAt = new Map(); // hash -> { at, failures }
  let pending = null; // one transaction at a time: { hash, order, sentAt }; no order means fees being unwrapped
  let collectAfter = 0;

  const chainTime = async () => Number((await client.getBlock()).timestamp);
  const read = (functionName, args) => ({ address: contract, abi: ordersAbi, functionName, args });

  async function checkPool(o) {
    if (o.pool.fee !== 0 || o.pool.tickSpacing !== 200) throw refuse('That is not a Pons pool.');
    if (!KNOWN_HOOKS.has(o.pool.hooks)) {
      const { quote, input, output } = assets(o);
      const hook = await client.readContract({ address: FACTORY_V3, abi: factoryAbi, functionName: 'hookOf', args: [quote === input ? output : input] })
        .catch((e) => { if (/revert/i.test(e.message)) return zeroAddress; throw e; });
      if (hook === zeroAddress || hook.toLowerCase() !== o.pool.hooks) throw refuse('That is not a Pons pool.');
    }
    const [sqrt] = await client.readContract({ address: STATE_VIEW, abi: stateAbi, functionName: 'getSlot0', args: [poolIdOf(o.pool)] });
    if (!sqrt) throw refuse('That pool does not exist.');
  }

  async function checkSignature(o, hash, signature) {
    const signer = await recoverTypedDataAddress({ ...typedData(o, contract), signature }).catch(() => null);
    if (signer?.toLowerCase() === o.maker) return;
    const answer = await client.readContract({ address: o.maker, abi: erc1271, functionName: 'isValidSignature', args: [hash, signature] }).catch(() => null);
    if (answer !== '0x1626ba7e') throw refuse('The signature does not match the order.');
  }

  /** Accepts a signed order after checking everything the contract would refuse later. */
  async function submit(json, signature) {
    let o;
    const now = await chainTime();
    try {
      o = parseOrder(json);
      checkRules(o, now, { executor, minFee: MIN_FEE });
    } catch (e) { throw refuse(e.message); }
    if (!/^0x([0-9a-f]{2}){0,2048}$/i.test(signature ?? '')) throw refuse('The signature is not valid.');
    const hash = hashTypedData(typedData(o, contract));
    if (store.get(hash)) return hash;
    if (store.open().length >= maxOpen) throw refuse('The keeper is full right now. Try again later.');
    if (revertsOf(o.maker) >= maxReverts) throw refuse('Too many fills for this wallet failed on chain.');
    if (store.open().filter((r) => r.order.maker === o.maker).length >= maxOpenPerMaker) throw refuse('Too many open orders for this wallet.');
    await checkSignature(o, hash, signature);
    await checkPool(o);
    const state = stateOf(o, await progressOf(o, hash), now);
    if (state.status !== 'open') throw refuse(`This order is already ${state.status}.`);
    await checkFunds(o);
    store.put({ hash, order: o, signature, status: 'open', filled: 0, fills: [], note: null, createdAt: now });
    return hash;
  }

  /** The first slice has to be payable, so unfunded orders cannot pile up and slow the others down. */
  async function checkFunds(o) {
    const { input } = assets(o), need = sliceOf(o, 0).amountIn;
    const [balance, allowed, [amount, expires]] = await client.multicall({ allowFailure: false, contracts: [
      { address: input, abi: erc20Abi, functionName: 'balanceOf', args: [o.maker] },
      { address: input, abi: erc20Abi, functionName: 'allowance', args: [o.maker, PERMIT2] },
      { address: PERMIT2, abi: permit2Abi, functionName: 'allowance', args: [o.maker, input, contract] },
    ] });
    if (balance < need || allowed < need || amount < need || expires < o.start) throw refuse('The wallet balance or approval does not cover this order yet.');
  }
  // A smart wallet can pass every check and still fail in the block, which costs the keeper gas each time.
  const revertsOf = (maker) => store.all().reduce((n, r) => n + (r.order.maker === maker ? r.reverts ?? 0 : 0), 0);

  async function progressOf(o, hash) {
    const [[filled, nextAt, cancelled], epoch] = await client.multicall({ allowFailure: false, contracts: [read('progress', [hash]), read('epochs', [o.maker])] });
    return { filled, nextAt, cancelled, epoch };
  }

  function backOff(hash, now) {
    const failures = (retryAt.get(hash)?.failures ?? 0) + 1;
    retryAt.set(hash, { at: now + Math.min(600, 15 * 2 ** (failures - 1)), failures });
  }

  /** Books the outcome of the transaction in flight. Returns false while it is still unknown. */
  async function resolvePending(now) {
    if (!pending) return true;
    const { hash: tx, order: hash } = pending;
    const r = await client.getTransactionReceipt({ hash: tx }).catch((e) => { if (e.name === 'TransactionReceiptNotFoundError') return null; throw e; });
    if (!r) {
      // Lost or replaced. Clearing is safe: a resend reuses the same nonce if it never landed, and the
      // contract refuses a slice twice if it did.
      const known = await client.getTransaction({ hash: tx }).catch((e) => { if (e.name === 'TransactionNotFoundError') return null; throw e; });
      if (!known && now > pending.sentAt + 60) { log(`${tx} was dropped`); pending = null; return true; }
      return false;
    }
    pending = null;
    if (!hash) {
      if (r.status !== 'success') collectAfter = now + 3600;
      log(`fees ${r.status === 'success' ? 'turned into ETH' : 'could not be unwrapped'} in ${tx}`);
    } else if (r.status === 'success') {
      const [e] = parseEventLogs({ abi: ordersAbi, eventName: 'Filled', logs: r.logs });
      const rec = store.get(hash);
      retryAt.delete(hash);
      store.patch(hash, { note: null, filled: e.args.slice + 1, fills: [...rec.fills, { tx, slice: e.args.slice, amountIn: String(e.args.amountIn), amountOut: String(e.args.amountOut), at: now }] });
      log(`${hash.slice(0, 10)} slice ${e.args.slice + 1}/${rec.order.slices} filled in ${tx}`);
    } else {
      backOff(hash, now);
      const rec = store.get(hash);
      store.patch(hash, { reverts: (rec.reverts ?? 0) + 1, note: 'The last attempt failed on chain. It will be tried again.' });
      if (revertsOf(rec.order.maker) >= maxReverts) {
        for (const r of store.open().filter((x) => x.order.maker === rec.order.maker)) store.patch(r.hash, { status: 'stopped', note: 'Stopped after repeated failures on chain.' });
      }
      log(`${hash.slice(0, 10)} reverted in ${tx}`);
    }
    return true;
  }

  async function work({ hash, order: o, signature }, now) {
    const progress = await progressOf(o, hash);
    const state = stateOf(o, progress, now);
    store.patch(hash, { status: state.status, filled: progress.filled });
    if (!state.due || (retryAt.get(hash)?.at ?? 0) > now) return;

    const swapIn = state.amountIn - (o.feeOnInput ? o.fee : 0n);
    let quoted;
    try {
      ({ result: [quoted] } = await client.simulateContract({
        address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ poolKey: o.pool, zeroForOne: o.zeroForOne, exactAmount: swapIn, hookData: '0x' }],
      }));
    } catch (e) {
      if (!/revert/i.test(e.message)) throw e;
      return store.patch(hash, { note: 'The pool cannot fill this size right now.' });
    }
    const minOutNow = decide(o, state, quoted, toleranceBps);
    if (minOutNow === null) return store.patch(hash, { note: 'Waiting for the price.' });

    const call = { ...read('fill', [o, signature, minOutNow]), account: executor ?? o.executor };
    let gas;
    try { gas = await client.estimateContractGas(call); } catch (e) {
      if (!/revert|TRANSFER_FROM_FAILED|allowance|insufficient/i.test(e.message)) throw e;
      backOff(hash, now);
      return store.patch(hash, { note: 'The fill would fail. Check the wallet balance and its approval.' });
    }
    const limit = (gas * 12n) / 10n;
    // This chain orders by arrival, so a tip buys nothing. Double the base fee leaves room for a rise.
    const maxFeePerGas = (await client.getBlock()).baseFeePerGas * 2n, maxPriorityFeePerGas = 0n;
    if (gas * maxFeePerGas > maxGasCost) return store.patch(hash, { note: 'Waiting for cheaper gas.' });
    if (!wallet) { log(`[watch only] ${hash.slice(0, 10)} slice ${progress.filled + 1}/${o.slices} is ready, gas ${gas}`); return; }

    await transact({ to: contract, data: encodeFunctionData(call), gas: limit, maxFeePerGas, maxPriorityFeePerGas }, hash, now);
  }

  async function transact(fields, order, now) {
    const nonce = await client.getTransactionCount({ address: executor, blockTag: 'pending' });
    // Every field is set here and the hash is known before sending, so a network timeout cannot lose track of it.
    const raw = await wallet.account.signTransaction({ type: 'eip1559', chainId: CHAIN_ID, nonce, ...fields });
    const tx = keccak256(raw);
    pending = { hash: tx, order, sentAt: now, raw };
    await client.sendRawTransaction({ serializedTransaction: raw });
    await client.waitForTransactionReceipt({ hash: tx, timeout: receiptTimeout }).catch(() => {});
    await resolvePending(now);
  }

  /** One pass over every open order. A failure on one order never stops the others. */
  async function tick() {
    const now = await chainTime();
    for (const record of store.open()) {
      if (!(await resolvePending(now))) return;
      if (record.status !== 'open') continue; // stopped earlier in this pass
      try { await work(record, now); } catch (e) { log(`${record.hash.slice(0, 10)}: ${e.shortMessage ?? e.message}`); }
    }
    await resolvePending(now);
  }

  /** Fees arrive as WETH but gas is paid in ETH, so earned fees are unwrapped once they are worth the gas. */
  async function collect() {
    if (!wallet) return;
    const now = await chainTime();
    if (now < collectAfter || !(await resolvePending(now))) return;
    const amount = await client.readContract({ address: WETH, abi: erc20Abi, functionName: 'balanceOf', args: [executor] });
    if (amount < collectFrom) return;
    const data = encodeFunctionData({ abi: wethAbi, functionName: 'withdraw', args: [amount] });
    const gas = ((await client.estimateGas({ account: executor, to: WETH, data })) * 12n) / 10n, maxFeePerGas = (await client.getBlock()).baseFeePerGas * 2n;
    if (gas * maxFeePerGas * 20n > amount) return; // never spends more than 5% on it
    await transact({ to: WETH, data, gas, maxFeePerGas, maxPriorityFeePerGas: 0n }, null, now);
  }

  return { submit, tick, collect, executor, lastRaw: () => pending?.raw };
}
