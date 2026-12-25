// Perpetual trading on Lighter (Robinhood Chain), straight from the browser. Orders go from the visitor to Lighter:
// nothing passes through the Ponspan server. The signer is Lighter's own release, lighter-go v1.0.17 web-wasm.
// The wallet signs once to register a trading key. That key lives in this tab only, and cannot send funds to
// anyone else, because Lighter wants the wallet's signature for that.
export const MAINNET = { base: 'https://api.rh.lighter.xyz/api/v1', chainId: 466324 };
export const TESTNET = { base: 'https://api.rh-testnet.lighter.xyz/api/v1', chainId: 300 };
const SIGNER_SHA256 = '8e0d682cb5cd8065c643aa0835c2588f5b28d581f80fd6199a436e2756faea69';
const TX = { order: 14, cancel: 15, cancelAll: 16, leverage: 20, register: 54 };
const SLOTS = Array.from({ length: 40 }, (_, i) => 77 + i); // 0-3 and 157 belong to Lighter's own apps
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (message, code) => Object.assign(new Error(message), { code });

let signer;
/** Loads the signer once, and refuses any file that is not the exact release. */
export function loadSigner(read) {
  signer ??= (async () => {
    const bytes = await read();
    if (hex(await crypto.subtle.digest('SHA-256', bytes)) !== SIGNER_SHA256) throw fail('The trading signer did not load correctly. Reload the page.');
    const go = new globalThis.Go(), { instance } = await WebAssembly.instantiate(bytes, go.importObject);
    go.run(instance);
    if (globalThis._signerVersion !== 2) throw fail('The trading signer did not start. Reload the page.');
  })().catch((e) => { signer = null; throw e; });
  return signer;
}
async function wasm(name, ...args) {
  const r = await globalThis[name](...args), out = typeof r === 'function' ? await r() : r;
  if (!out || out.error) throw fail(`Lighter's signer refused this: ${out?.error ?? 'no answer'}.`);
  return out;
}

/** A decimal string as whole units, without floating point: units("1.25", 4) is 12500. Extra digits are cut. */
export function units(text, decimals) {
  const m = /^(\d+)(?:\.(\d*))?$/.exec(String(text).trim());
  if (!m) throw fail('Enter the amount as a number, such as 0.5.');
  return BigInt(m[1] + (m[2] ?? '').slice(0, decimals).padEnd(decimals, '0'));
}
export const fromUnits = (raw, decimals) => { const s = String(raw).padStart(decimals + 1, '0'); return decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, '') : s; };

/** What an order means in Lighter's whole units. `worst` is the price it can never fill beyond. */
export function plan(m, { side, type, size, price, slippage = 1, reduceOnly = false }, book) {
  const buy = side === 'long', base = units(size, m.sizeDecimals);
  if (base <= 0n) throw fail(`The smallest size here is ${m.minBase} ${m.symbol}.`);
  let px;
  if (type === 'limit') px = units(price, m.priceDecimals);
  else {
    if (!(slippage >= 0.05 && slippage <= 10)) throw fail('Set slippage between 0.05 and 10%.');
    const best = Number(buy ? book.ask : book.bid);
    if (!(best > 0)) throw fail('There is nobody on the other side of this market right now.');
    const raw = best * (1 + (buy ? 1 : -1) * slippage / 100) * 10 ** m.priceDecimals;
    px = BigInt(buy ? Math.floor(raw) : Math.ceil(raw)); // rounds toward the user, never past the slippage
  }
  if (px <= 0n || px > 4294967295n) throw fail('That price is outside what this market accepts.');
  const worst = Number(px) / 10 ** m.priceDecimals, value = Number(base) / 10 ** m.sizeDecimals * (type === 'limit' ? worst : Number(buy ? book.ask : book.bid));
  if (!reduceOnly && (Number(base) / 10 ** m.sizeDecimals < Number(m.minBase) || value < Number(m.minQuote))) throw fail(`The smallest order here is ${m.minBase} ${m.symbol} and $${Number(m.minQuote)}.`);
  return { market: m.id, base: String(base), price: String(px), isAsk: buy ? 0 : 1, market_order: type !== 'limit', reduceOnly: reduceOnly ? 1 : 0, worst, value, size: fromUnits(base, m.sizeDecimals) };
}

export function createClient(net = MAINNET, fetcher = (...a) => fetch(...a)) {
  let me = null; // { account, slot, l1 }
  async function rest(path, init) {
    let res, body;
    try { res = await fetcher(net.base + path, { ...init, signal: AbortSignal.timeout(12000) }); body = await res.json(); } catch { throw fail('Lighter did not answer. Try again in a moment.', 'network'); }
    if (body?.code === 200) return body;
    if (body?.code === 20558) throw fail('Lighter does not offer trading where you are.', 20558);
    if (res.status === 429) throw fail('Lighter is limiting requests. Wait a minute and try again.', 429);
    throw fail(body?.message ? `Lighter refused this: ${body.message}.` : 'Lighter did not answer. Try again in a moment.', body?.code);
  }
  const nonce = async (account, slot) => (await rest(`/nextNonce?account_index=${account}&api_key_index=${slot}`)).nonce;

  /** Follows a transaction until Lighter ran it. An unanswered send is looked up, never sent again. */
  async function settle(hash) {
    for (let i = 0; i < 16; i++) {
      await sleep(i < 4 ? 500 : 1500);
      const tx = await rest(`/tx?by=hash&value=${hash}`).catch(() => null);
      if (!tx || tx.status === 1) continue;
      let info = {}; try { info = JSON.parse(tx.event_info); } catch { /* no details */ }
      let error = info.ae; try { error = JSON.parse(info.ae).message; } catch { /* plain text */ }
      if (tx.status === 0 || error) throw fail(`Lighter refused this: ${error || info.message || 'no reason given'}.`);
      return tx;
    }
    throw fail('Lighter has not confirmed this yet. Check your positions before you try again.', 'pending');
  }
  async function push(type, { txInfo, txHash }) {
    const form = new FormData();
    for (const [k, v] of Object.entries({ tx_type: type, tx_info: txInfo, price_protection: false })) form.append(k, String(v));
    await rest('/sendTx', { method: 'POST', body: form }).catch((e) => { if (e.code !== 'network') throw e; });
    return settle(txHash);
  }
  // One at a time: each transaction needs the nonce after the one before it.
  let line = Promise.resolve();
  const act = (type, sign) => { const run = line.then(async () => { if (!me) throw fail('Start trading first.'); return push(type, await sign(await nonce(me.account, me.slot))); }); line = run.catch(() => {}); return run; };

  return {
    get session() { return me; },
    allowed: () => rest('/geoLocation').then(() => true, (e) => { if (e.code === 20558) return false; throw e; }),
    /** The wallet's main Lighter account, or null when it has never deposited. */
    async find(l1) {
      try { const r = await rest(`/accountsByL1Address?l1_address=${l1}`); return Math.min(...r.sub_accounts.map((a) => a.index)); }
      catch (e) { if (e.code === 21100) return null; throw e; }
    },
    async market(id) {
      const [m] = (await rest(`/orderBookDetails?market_id=${id}`)).order_book_details;
      return { id: m.market_id, symbol: m.symbol, active: m.status === 'active', reduceOnlyNow: Boolean(m.market_config?.force_reduce_only), sizeDecimals: m.supported_size_decimals, priceDecimals: m.supported_price_decimals, minBase: m.min_base_amount, minQuote: m.min_quote_amount, mark: +m.mark_price, minMargin: m.min_initial_margin_fraction, defaultMargin: m.default_initial_margin_fraction, maintenance: m.maintenance_margin_fraction, takerFee: +m.taker_fee };
    },
    async book(id) { const b = await rest(`/orderBookOrders?market_id=${id}&limit=5`); return { ask: b.asks[0]?.price, bid: b.bids[0]?.price }; },
    async account(index) {
      const a = (await rest(`/account?by=index&value=${index}`)).accounts[0];
      return { index, l1: a.l1_address, collateral: +a.collateral, available: +a.available_balance, total: +a.total_asset_value, positions: a.positions.filter((p) => +p.position !== 0).map((p) => ({ market: p.market_id, symbol: p.symbol, side: p.sign > 0 ? 'long' : 'short', size: p.position, entry: +p.avg_entry_price, value: +p.position_value, pnl: +p.unrealized_pnl, liquidation: +p.liquidation_price, margin: +p.initial_margin_fraction })),
        margins: Object.fromEntries(a.positions.map((p) => [p.market_id, { fraction: Math.round(+p.initial_margin_fraction * 100), mode: p.margin_mode }])) };
    },
    /** Registers a fresh trading key. `signText` shows the text in the wallet. */
    async register(l1, account, signText, keep) {
      const { api_keys: keys } = await rest(`/apikeys?account_index=${account}&api_key_index=255`);
      const slot = keep ?? SLOTS.find((s) => !keys.some((k) => k.api_key_index === s));
      if (slot == null) throw fail('This Lighter account has no free trading key slot.');
      const seed = hex(crypto.getRandomValues(new Uint8Array(32))), expires = Date.now() + 600_000, n = await nonce(account, slot);
      const made = await wasm('_createECDSAClient', seed, net.chainId, account, n, expires, slot, false);
      // The wallet only ever sees Lighter's registration text for this account and slot.
      if (!made.body.startsWith('Register Lighter Account\n\npubkey: 0x') || !made.body.toLowerCase().includes(made.pk.toLowerCase())) throw fail('The registration text does not look right. Nothing was signed.');
      const signature = await signText(made.body);
      await push(TX.register, await wasm('_signChangeECDSAPubKey', account, signature, n, expires, slot));
      me = { account, slot, l1 };
      return { ...me, key: made.prv };
    },
    /** Picks up the key this tab already registered. */
    async resume({ account, slot, l1, key }) {
      const n = await nonce(account, slot); await wasm('_createECDSAClientByPrv', key, net.chainId, account, n, Date.now() + 600_000, slot, false);
      me = { account, slot, l1 };
      await this.orders(null); // proves that Lighter still accepts the key
    },
    forget() { me = null; },
    async orders(market) {
      const { token } = await wasm('_createAuthToken', me.account, me.slot);
      const r = await rest(`/accountActiveOrders?account_index=${me.account}${market == null ? '' : `&market_id=${market}`}`, { headers: { authorization: token } });
      return r.orders.map((o) => ({ id: String(o.order_index), market: o.market_index, side: o.is_ask ? 'short' : 'long', price: o.price, left: o.remaining_base_amount, size: o.initial_base_amount, reduceOnly: o.reduce_only, expires: o.order_expiry }));
    },
    order(p, { days = 28 } = {}) {
      const id = Number(crypto.getRandomValues(new Uint32Array(1))[0]) * 256 + 1; // the client's own order number
      return act(TX.order, (n) => wasm('_signCreateOrder', me.account, p.market, id, p.base, p.price, p.isAsk, p.market_order ? 1 : 0, p.market_order ? 0 : 1, p.reduceOnly, '0', p.market_order ? 0 : Date.now() + days * 86_400_000, n));
    },
    /** Sends a market order and reports what really filled. Lighter also accepts orders it then fills only in part, or
     * not at all, so the answer comes from the position itself. */
    async fill(p) {
      const held = async () => { const x = (await this.account(me.account)).positions.find((o) => o.market === p.market); return x ? (x.side === 'long' ? 1 : -1) * x.size : 0; };
      const before = await held();
      await this.order(p);
      for (let i = 0; i < 5; i++) { await sleep(i ? 1000 : 300); const now = await held(); if (now !== before) return { filled: Math.abs(now - before), wanted: +p.size }; }
      return { filled: 0, wanted: +p.size };
    },
    cancel: (market, id) => act(TX.cancel, (n) => wasm('_signCancelOrder', me.account, market, String(id), n)),
    /** `margin` is the initial margin in basis points: 1000 means 10x. Mode 0 is cross margin. */
    leverage: (market, margin, mode = 0) => act(TX.leverage, (n) => wasm('_signUpdateLeverage', me.account, market, margin, mode, n)),
  };
}
