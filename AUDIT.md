# Audit brief: PonspanOrders

Status on 25 December 2026: deployed at `0x17b5207a76671f8530f4d96dd890daeadc8aa8ba` and verified on Blockscout. **No independent audit.** The results below are the author's own checks.

## Scope

| | |
| - | - |
| In scope | `contracts/PonspanOrders.sol`, one contract, 204 non-blank, non-comment-only lines |
| SHA-256 | `e549f76c29125f980f8ef2cd7d035da69fd7842cde08d283843bba2407656bd2` |
| Compiler | Solidity 0.8.28, EVM cancun, optimizer on, 10,000 runs, no libraries |
| Chain | Robinhood Chain, id 4663 |
| Useful extra | `keeper/keeper.js`, `keeper/orders.js` (fills orders), `server/orders.js` (drafts what users sign), `public/guard.js` (checks transactions before the wallet opens) |
| Out of scope | Uniswap v4 PoolManager, Permit2, WETH and the Pons hooks themselves |

Constructor: PoolManager `0x8366a39CC670B4001A1121B8F6A443A643e40951`, Permit2 `0x000000000022D473030F116dDEE9F6B43aC78BA3`, WETH `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73`.

## What it does

A maker signs an EIP-712 order and gives this contract a Permit2 allowance. The named executor calls `fill`. Each fill pulls one slice from the maker, swaps it in one Uniswap v4 pool, sends the proceeds to the maker and a signed fixed fee to the caller. A limit order is one slice; a TWAP has several. There is no owner, upgrade, pause or custody between calls. ETH pools use WETH on the maker's side.

## Properties that must hold

1. Only the maker's signature (ECDSA, or ERC-1271 for a contract) can cause a transfer from the maker.
2. Across all fills at most `amountIn` leaves the maker, fee included.
3. Every fill delivers at least the slice's share of `minOut`, rounded up and measured at the maker's wallet, or reverts entirely.
4. Slices fill in order, once each, at least `interval` apart, from `start` to `deadline`.
5. `cancel` and `cancelAll` stop all later fills, including for orders never seen on chain.
6. A caller can raise the minimum, never lower it, and cannot change the pool, recipient or fee.
7. Tokens and ETH that reach the contract by accident are not paid out as proceeds. The contract ends each fill with the balance it started with (standard tokens).
8. A signature is valid on one chain and one contract only.

## Trust and accepted risks

- **The executor is trusted for price above the floor.** A stolen key can sandwich or time fills down to `minOut`. This matters most for TWAPs, whose floor is fixed at signing.
- **Hooks are signed, not checked on chain.** The contract accepts any pool the maker signs. The site and keeper only offer known Pons hooks.
- **The fee has no cap on chain.** It is in the signed order; the site refuses fees above 5% of a slice.
- **Tokens with transfer tax, rebasing or callbacks** are not supported as a feature. The minimum still applies to what arrives.
- **Two orders may have equal terms.** `salt` separates them; the site uses 128 random bits.
- An `interval` of zero lets all slices fill in one block. The site requires 30 seconds for TWAPs.
- Accidental deposits cannot be recovered. There is deliberately no rescue function.

## Where we would like the most attention

1. Reentrancy through hooks, tokens and ERC-1271 wallets, including two orders of one maker and `cancel` during a fill.
2. Measuring `received` as a balance difference: can anything outside this fill be counted as proceeds?
3. Pons hooks that return deltas: is `dIn == -amountIn && dOut > 0` enough?
4. The shared Permit2 allowance when a maker has several orders.
5. EIP-7702 accounts and permissive ERC-1271 wallets.
6. Hash encoding in `hashOrder`, split in two parts because of the stack limit.
7. Delta decoding, casts and price limits against v4.

## Author's checks

- **Tests:** 31 pass on a live fork, using four real Pons pools in both directions, with fuzzing of slice sums and signed terms.
- **Coverage:** 100% of branches, 98.9% of lines.
- **Mutation:** 24 rules were removed or changed one at a time; 22 were caught. The other two are redundant guards: without the `code.length` check in `_checkSignature` an empty reply is still refused, and `_send` checks for token code after a swap that already needs a working token.
- **Keeper:** 14 end-to-end checks on a local fork.
- **Opcodes:** `TSTORE`, `TLOAD`, `MCOPY` and `PUSH0` answer correctly through `eth_call` on the real chain.
- **Slither 0.11.4** (informational detectors off): 8 results, none treated as a defect:

| Detector | Why it was left |
| - | - |
| reentrancy (`locked`) | The write is the lock being released; `progress` is written before any outside call |
| reentrancy-events | The event needs the result of the swap |
| divide-before-multiply (2) | Intended: the last slice carries the remainder, and minimums round up |
| unused-return (2) | `settle` returns the amount paid; v4 reverts at the end of `unlock` if a balance is open |
| missing-zero-check | The deploy page checks the deployed code and all three addresses |
| timestamp | Schedules are in seconds; the operator of the sequencer can shift them slightly |

## Run it

    forge test                      # needs Foundry; RPC_URL overrides the public node
    forge coverage --report summary
    npm ci && npm run test:fork     # keeper, after forge test

Tests follow the latest block, so amounts differ between runs. The public node limits heavy use; a local `anvil --fork-url` as `RPC_URL` avoids that.

Any change to the contract after the audit changes the SHA-256 above and needs a new review. The deploy page compares the code on chain with the local build.
