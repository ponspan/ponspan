# Perpetual trading through Lighter

The browser creates a Lighter trading key, the wallet registers it with one signature, and orders go straight from the browser to Lighter. The key lives in the tab's session storage and is gone when the tab closes.

## Tested on 25 December 2026

On Lighter's Robinhood Chain testnet (`npm run test:perps`, and by hand on `/perps` of `npm run fork`): key registration, leverage, market and limit orders, cancel, reload, reduce-only close, orders beyond the margin, an unregistered key. The USDG swap and the deposit ran against Lighter's mainnet contract on a local copy of the chain.

## Not tested

- Anything on Lighter's mainnet. Its docs say ECDSA keys work there; nobody has confirmed it with this site.
- How long a mainnet deposit takes to be credited, and what a visitor sees from a blocked country beyond code 20558.
- Withdrawals: the page links to Lighter, where the same wallet can withdraw.

## Facts

- Signing uses chain id 466324, not 4663. Testnet: `api.rh-testnet.lighter.xyz`, chain id 300.
- The signer is Lighter's own release, pinned by hash. See `vendor/lighter/README.md`.
- `deposit(address, uint16 asset, uint8 route, uint256)`: USDG is asset 3, route 0 is perpetuals, minimum 1 USDG.
- Lighter can accept a market order and fill none of it, so the page reads the position to report the fill.
- A trading key can trade and withdraw to its owner. A stolen key can still lose money through bad orders.
- Lighter's terms exclude the US, Canada and the UK among others. Orders must keep coming from the visitor's browser: relaying them would hide where they are.

Sources: https://docs.lighter.xyz/developers/robinhood-chain/overview.md , https://github.com/elliottech/lighter-go , https://lighter.xyz/terms
