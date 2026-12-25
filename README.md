<p align="center"><img src="public/icon-180.png" width="96" alt="Ponspan logo"></p>

# Ponspan

A trading terminal for tokens launched on [Pons](https://docs.ponsfamily.com), on Robinhood Chain (chain id 4663).

[ponspan.com](https://ponspan.com) · [@usePonspan](https://x.com/usePonspan)

Token: [$PONSPAN on Pons](https://ponsfamily.com/launchpad/0xee3484630cc4fd204a08a66c4d9cab8514b3e434), contract `0xee3484630cc4fd204a08a66c4d9cab8514b3e434`

Trades use real funds from the visitor's own wallet. Ponspan never holds funds or keys.

> **Not audited.** Neither the site nor the order contract has had an independent audit. Start with small amounts.

## What it does

| Page | What you can do | Where it settles |
| - | - | - |
| `/trade` | Market, limit and TWAP orders on Pons v2 and v3 pools | Uniswap v4 pools on Robinhood Chain |
| `/stocks` | Prices for stock tokens; the most liquid ones can be bought and sold | Uniswap v4 pools |
| `/perps` | Long or short from the browser | [Lighter](https://lighter.xyz) on Robinhood Chain |
| `/launch` | Create a token through the Pons factory | Pons contracts |

- **Prices** come from the pools' own contracts. Quotes use the v4 Quoter with the Pons hook applied, so hook fees and creator tax are included.
- **Every transaction is checked in the browser** against the terms on screen, right before the wallet opens (`public/guard.js`).
- **Limit and TWAP orders are signatures.** They keep running after the page is closed.

## How limit and TWAP orders work

1. The wallet wraps ETH if needed and gives the order contract a limited Permit2 allowance.
2. The user signs the order (EIP-712). Signing costs no gas, and the funds stay in the wallet.
3. The keeper, a small server, watches the pool and calls `fill` when a slice is due and the result is good enough.
4. The contract takes one slice, swaps it, and sends the result to the wallet in the same transaction.

The contract refuses a fill that takes more than the signed amount, pays less than the signed minimum, uses another pool or recipient, or comes ahead of schedule. It has no owner, no upgrade and no pause.

| | |
| - | - |
| Contract | [`0x17b5207a76671f8530f4d96dd890daeadc8aa8ba`](https://robinhoodchain.blockscout.com/address/0x17b5207a76671f8530f4d96dd890daeadc8aa8ba) |
| Source | [`contracts/PonspanOrders.sol`](contracts/PonspanOrders.sol), verified on Blockscout (exact match) |
| Compiler | Solidity 0.8.28, optimizer on with 10,000 runs, EVM `cancun` |

If the keeper is down, orders wait and funds stay in the wallet. Design, limits and remaining risks are in [ORDERS.md](ORDERS.md) (Indonesian).

## Fees

- Market swaps: no Ponspan fee. Pool and creator fees set through Pons, and network gas, still apply.
- Limit and TWAP: a keeper fee per fill, at least 0.00003 ETH or 0.1 USDG, shown before signing.

## Run it

Needs Node.js 20 or newer.

```bash
npm install
npm start
```

The site opens on http://localhost:4663 and reads the live chain. **Trades there use real funds.** To try everything with test funds, use the local copy of the chain below.

### With test funds

Needs [Foundry](https://getfoundry.sh).

```bash
npm run test:contracts
npm run fork
```

http://localhost:4666 then runs the site, the keeper and the order contract on a local copy of the chain, with a built-in test wallet. Real wallets cannot connect there.

## Configuration

Copy names from [`.env.example`](.env.example). Nothing is required for browsing and market orders.

| Variable | Used by | Meaning |
| - | - | - |
| `RPC_URL` | site, keeper | Robinhood Chain RPC. Defaults to `https://robinhood.drpc.org` |
| `PORT` | site | Defaults to 4663 |
| `LIVE_WALLET` | site | `0` turns real trading off |
| `ORDERS_ADDRESS` | site, keeper | The order contract. Opens limit and TWAP orders |
| `KEEPER_URL` | site | Where the keeper listens. Defaults to `http://127.0.0.1:4664` |
| `KEEPER_TOKEN` | site, keeper | Shared secret between the two |
| `KEEPER_KEY` | keeper only | Key of the wallet that pays gas for fills. Use a separate wallet with little ETH |

Never commit `.env` files, and never give `KEEPER_KEY` to the site's host. Without it, the keeper only watches.

## Tests

| Command | What it covers | Needs |
| - | - | - |
| `npm test` | Transaction checks, order rules, sign-in, launch data, perpetual orders | Node.js |
| `npm run test:contracts` | The contract against real Pons pools on a fork | Foundry |
| `npm run test:fork` | The keeper end to end on a local copy. Run `test:contracts` first | Foundry |
| `npm run test:swaps` | Buys and sells every listed market on a local copy. `LAUNCH=1` and `STOCKS=1` cover those pages | Foundry |
| `npm run test:perps` | Orders on Lighter's testnet with a throwaway wallet | Node.js |

`/check` on the site runs every order type from one wallet with small real amounts.

## Project layout

```
public/          Pages and browser code: vanilla ES modules, no framework
server/          HTTP API: prices, quotes, swap building, orders, launches
api/             Entry point for Vercel
contracts/       PonspanOrders.sol
keeper/          The keeper, the local test copy and its end-to-end tests
test/            Unit tests
test-contracts/  Contract tests (Foundry)
test-net/        Lighter testnet test
scripts/         Build and deployment
vendor/lighter/  Lighter's own browser signer, pinned by hash
verify/          Compiler input used for verification
```

## Deploy

**Site.** `vercel.json` builds the pages into `dist/` and serves `/api` from `api/index.js`.

**Contract.** `npm run deploy:contract` opens a local page that hands one transaction to your browser wallet. It never asks for a private key, and it compares the deployed code with this build.

**Keeper.** Run exactly one instance, with a volume on `/data`.

```bash
npm run keeper:setup -- 0xYOUR_ORDER_CONTRACT
fly auth login
npm run keeper:fly
```

`keeper:setup` writes a new keeper wallet and token to `.env.keeper`, which git ignores. Change the app name in `fly.toml` first. For another host, use the `Dockerfile`. Point an uptime monitor at `/health/gas`.

## Known limits

- The pool list covers the 20 busiest v3 and 20 busiest graduated v2 pools. Paste a token address to open another. Pons v1 and v2 bonding curves are not included.
- Limit and TWAP orders work on pools priced in ETH or USDG. There is no stop loss.
- There is one keeper. Orders can fill late, in part, or not at all.
- Perpetuals passed on Lighter's testnet; see [PERPS.md](PERPS.md) for what was and was not tested. Withdrawals happen on Lighter.
- Stock tokens and perpetuals are not available in every country, including the United States, Canada and the United Kingdom.

## Security

Audit scope and notes: [AUDIT.md](AUDIT.md). For a security problem, contact [@usePonspan](https://x.com/usePonspan) privately before posting about it. Ponspan never asks for a private key or seed phrase.

## Legal

© 2026 Ponspan Strategy LLC. The order contract is under the MIT license, as marked in its source. `vendor/lighter/` is Lighter's, under Apache-2.0. No license has been chosen for the rest yet, so all rights are reserved.

Ponspan is independent. It is not affiliated with or endorsed by Pons, Robinhood, Uniswap or Lighter. Nothing here is financial advice. See the [terms and risks](https://ponspan.com/terms).
