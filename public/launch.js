import { $, h, fill, api } from './common.js';
import { mountCoin } from './ascii.js';
import { wallet, onWallet, connect, onChain, useChain, send, walletError } from './wallet.js';
import { checkLaunch, toRaw } from './guard.js';

const ETH = '0x0000000000000000000000000000000000000000', EXPLORER = 'https://robinhoodchain.blockscout.com', PENDING = 'ponspan.launch';
const form = $('#form'), msg = $('#msg'), go = $('#go');
let busy = false, fee = null, logoOk = '';
const say = (t, bad) => { fill(msg, t); msg.className = `msg ${bad ? 'bad' : ''}`; };
const drawCoin = mountCoin($('#coin'));
const eth = (raw) => String(+(Number(raw) / 1e18).toFixed(6));
const short = (a) => `${a.slice(0, 8)}…${a.slice(-6)}`;

function renderStatus() {
  const row = (k, v) => h('div', {}, h('dt', {}, k), h('dd', {}, v));
  fill($('#status'), row('Launch fee', fee ? `${eth(fee)} ETH` : '–'), row('Paid to', 'Pons'), row('Creator fees go to', wallet.account ? short(wallet.account) : 'Your wallet'));
  go.textContent = !wallet.account ? 'Connect wallet' : onChain() ? 'Review launch' : 'Switch to Robinhood Chain';
}
onWallet(renderStatus); renderStatus();
const loadFee = () => api('launch/status').then((s) => { fee = s.fee; renderStatus(); }).catch(() => setTimeout(loadFee, 6000));
loadFee();
api('launch/assets').then((list) => form.pair.replaceChildren(...list.map((a) => h('option', { value: a.symbol === 'ETH' ? ETH : a.pair_token.toLowerCase() }, a.symbol === 'ETH' ? 'ETH' : `${a.symbol}, ${a.name.replace(' • Robinhood Token', '')}`)))).catch(() => {});

// The logo is stored on chain as a link, so it has to load before anyone pays for the launch.
let logoSeq = 0;
async function loadLogo() {
  const url = form.logo.value.trim(), n = ++logoSeq;
  logoOk = ''; $('#logoHint').textContent = url ? 'Loading the image…' : HINT;
  if (!url) return drawCoin(null);
  const open = (cors) => new Promise((ok, no) => { const i = new Image(); if (cors) i.crossOrigin = 'anonymous'; i.onload = () => ok(i); i.onerror = no; i.src = url; });
  try {
    if (!/^https:\/\/[^\s"<>]+$/.test(url)) throw 0;
    // Hosts that refuse cross-site reads still work as a logo; only the coin preview stays blank.
    const img = await open(true).catch(async () => { await open(false); return null; });
    if (n !== logoSeq) return;
    logoOk = url; drawCoin(img); $('#logoHint').textContent = img ? 'The image loads. Keep it online: the link is permanent.' : 'The image loads, but its host does not allow a preview here.';
  } catch { if (n === logoSeq) { drawCoin(null); $('#logoHint').textContent = 'No image loads from that link. Use a direct https link to a PNG, JPEG or WebP.'; } }
}
const HINT = $('#logoHint').textContent;
form.logo.addEventListener('change', loadLogo);
form.addEventListener('input', () => { $('#ticker').textContent = form.symbol.value.toUpperCase(); $('#buyBox').hidden = form.pair.value !== ETH; });

const size = (s) => new TextEncoder().encode(s).length;
function read() {
  const v = (k) => form[k].value.trim(), name = v('name'), symbol = v('symbol').toUpperCase(), tax = Number(v('tax') || 0), buy = form.pair.value === ETH ? v('buy') || '0' : '0';
  let twitter = v('twitter'), website = v('website');
  if (!/^[\p{L}\p{N}]+( [\p{L}\p{N}]+)*$/u.test(name) || size(name) > 64) throw new Error('Give the token a name using letters, digits and single spaces.');
  if (!/^[\p{L}\p{N}]{1,10}$/u.test(symbol) || size(symbol) > 16) throw new Error('Give it a symbol of up to 10 letters or digits.');
  if (!v('logo') || logoOk !== v('logo')) throw new Error('Add a link to a logo that loads.');
  if (size(v('logo')) > 512) throw new Error('The logo link is too long.');
  if (!(tax >= 0 && tax <= 10)) throw new Error('Creator tax goes from 0 to 10%.');
  if (!/^\d{1,2}(\.\d{0,18})?$/.test(buy) || +buy > 10) throw new Error('The opening buy goes from 0 to 10 ETH.');
  if (twitter && !/^@?\w{1,15}$/.test(twitter)) throw new Error('Enter the X handle only, such as @ponspan.');
  if (twitter) twitter = `https://x.com/${twitter.replace('@', '')}`;
  if (website && !/^https:\/\//.test(website)) website = `https://${website}`;
  if (website && !/^https:\/\/[^\s"<>/]+\.[^\s"<>]+$/.test(website)) throw new Error('That website link does not look right.');
  if (size(v('description')) > 2048) throw new Error('The description is too long.');
  const salt = `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  return { name, symbol, logo: v('logo'), description: v('description'), twitter, website, pair: form.pair.value, taxBps: Math.round(tax * 100), buyback: form.buyback.checked, buy: String(toRaw(buy, 18)), salt, account: wallet.account };
}

function review(t, built) {
  return new Promise((done) => {
    const row = (k, v) => h('div', {}, h('dt', {}, k), h('dd', {}, v)), pair = form.pair.selectedOptions[0].textContent;
    const d = h('dialog', { class: 'sheet' }, h('h2', {}, `Launch ${t.symbol}`),
      h('dl', { class: 'est' }, row('Name', t.name), row('Priced in', pair), row('Supply', '1 billion'), row('Creator tax', `${t.taxBps / 100}%`), row('Buyback', t.buyback ? 'On' : 'Off'), row('Creator fees go to', short(t.account)),
        row('Launch fee', `${eth(built.fee)} ETH`), +t.buy > 0 && row('Opening buy', `${eth(t.buy)} ETH`), row('You pay, plus gas', `${eth(BigInt(built.fee) + BigInt(t.buy))} ETH`)),
      h('p', { class: 'dim' }, 'This creates a public token with real funds. The name, symbol, logo, pair and tax cannot be changed afterwards, and the launch cannot be undone.'),
      h('p', { class: 'dim' }, 'By continuing you accept the ', h('a', { href: '/terms', target: '_blank', style: 'text-decoration: underline' }, 'terms and risks'), '.'),
      h('button', { class: 'go', onclick: () => d.close('yes') }, 'Continue in wallet'), h('button', { class: 'textbtn', onclick: () => d.close('') }, 'Cancel'));
    d.addEventListener('close', () => { d.remove(); done(d.returnValue === 'yes'); });
    document.body.append(d); d.showModal();
  });
}

const lock = (on) => { busy = on; for (const e of form.elements) e.disabled = on; };
/** Follows a sent launch to its result. A reload picks it up again, so nobody pays twice for one token. */
async function follow({ hash, symbol }) {
  const tx = h('a', { href: `${EXPLORER}/tx/${hash}`, target: '_blank', rel: 'noopener', style: 'text-decoration: underline' }, 'See the transaction');
  say([`Launching ${symbol}… `, tx]);
  for (let i = 0; i < 60; i++) {
    const r = await api(`launch/created?hash=${hash}`).catch(() => null);
    if (r?.status === 'failed') { localStorage.removeItem(PENDING); say(['The launch failed on chain. Only gas was spent. ', tx], true); return; }
    if (r?.status === 'success') {
      localStorage.removeItem(PENDING);
      say([`${symbol} is live at ${r.token}. `, h('a', { class: 'btn small solid', href: `/trade?pool=${r.token}` }, `Trade ${symbol}`), ' ', tx]);
      return;
    }
    await new Promise((f) => setTimeout(f, 2000));
  }
  say(['Still pending. Check the transaction before you launch again. ', tx], true);
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  try {
    if (!wallet.account) { await connect(); return; }
    if (!onChain()) { await useChain(); renderStatus(); return; }
    const t = read();
    lock(true); say('Checking the launch on chain…');
    const built = await api('launch/build', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(t) });
    checkLaunch(built, t, built.fee);
    if (!await review(t, built)) { say('Cancelled. Nothing was sent.'); return; }
    say('Confirm the launch in your wallet…');
    const sent = { hash: await send(built.tx, t.account), symbol: t.symbol };
    localStorage.setItem(PENDING, JSON.stringify(sent));
    await follow(sent);
  } catch (err) { say(walletError(err), true); } finally { lock(false); renderStatus(); }
});
try { const sent = JSON.parse(localStorage.getItem(PENDING)); if (/^0x[0-9a-f]{64}$/i.test(sent?.hash)) { lock(true); follow(sent).finally(() => lock(false)); } } catch { /* nothing pending */ }
