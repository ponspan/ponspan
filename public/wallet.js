// Browser wallet connection (EIP-6963, with window.ethereum as fallback).
import { h } from './common.js';

const CHAIN = {
  chainId: '0x1237', chainName: 'Robinhood Chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://robinhood.drpc.org'], blockExplorerUrls: ['https://robinhoodchain.blockscout.com'],
};
const LAST = 'ponspan.wallet';
// On a local test copy only the built-in test wallet may connect: a real one would send to the real chain.
const FORK = 'fork' in document.documentElement.dataset, TEST_WALLET = 'local.ponspan.test';
const found = new Map();
export const wallet = { account: null, provider: null, name: '', chain: null };
export const onChain = () => wallet.chain === 4663;
let changed = () => {};
export const onWallet = (fn) => { changed = fn; };

addEventListener('eip6963:announceProvider', (e) => {
  const { info, provider } = e.detail;
  if (found.has(info.rdns) || FORK !== (info.rdns === TEST_WALLET)) return;
  found.set(info.rdns, { id: info.rdns, name: info.name, icon: info.icon, provider });
  if (localStorage.getItem(LAST) === info.rdns) resume(found.get(info.rdns));
});
dispatchEvent(new Event('eip6963:requestProvider'));

const options = () => (found.size ? [...found.values()] : window.ethereum && !FORK ? [{ id: 'injected', name: 'Browser wallet', provider: window.ethereum }] : []);

const listening = new Set();
async function use(w, accounts) {
  if (!accounts[0]) return;
  const chain = Number(await w.provider.request({ method: 'eth_chainId' }));
  if (!listening.has(w.provider)) {
    listening.add(w.provider);
    w.provider.on?.('accountsChanged', (a) => { if (wallet.provider === w.provider) { wallet.account = a[0] ?? null; changed(); } });
    w.provider.on?.('chainChanged', (id) => { if (wallet.provider === w.provider) { wallet.chain = Number(id); changed(); } });
  }
  Object.assign(wallet, { provider: w.provider, name: w.name, account: accounts[0], chain });
  localStorage.setItem(LAST, w.id);
  changed();
}
/** Reconnects without a prompt when the wallet still trusts this page. */
async function resume(w) { try { await use(w, await w.provider.request({ method: 'eth_accounts' })); } catch { /* stays disconnected */ } }

function choose(list) {
  return new Promise((done) => {
    const d = h('dialog', { class: 'sheet' }, h('h2', {}, 'Choose a wallet'),
      list.map((w) => h('button', { class: 'btn', onclick: () => { d.returnValue = w.id; d.close(w.id); } }, w.icon?.startsWith('data:image/') && h('img', { src: w.icon, alt: '', width: 22, height: 22 }), w.name)),
      h('button', { class: 'textbtn', onclick: () => d.close('') }, 'Cancel'));
    d.addEventListener('close', () => { d.remove(); done(list.find((w) => w.id === d.returnValue)); });
    document.body.append(d); d.showModal();
  });
}

export async function connect() {
  const list = options();
  if (!list.length) throw new Error('No wallet found. Open this page in a browser with a wallet extension.');
  const w = list.length === 1 ? list[0] : await choose(list);
  if (!w) return false;
  await use(w, await w.provider.request({ method: 'eth_requestAccounts' }));
  return Boolean(wallet.account);
}
export function disconnect() { localStorage.removeItem(LAST); Object.assign(wallet, { account: null, provider: null, name: '', chain: null }); changed(); }

export async function useChain() {
  const { provider } = wallet, current = async () => { wallet.chain = Number(await provider.request({ method: 'eth_chainId' })); return onChain(); };
  if (await current()) return;
  try { await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN.chainId }] }); }
  catch (e) {
    if (e.code === 4001) throw e;
    await provider.request({ method: 'wallet_addEthereumChain', params: [CHAIN] });
  }
  if (!await current()) throw new Error('Switch your wallet to Robinhood Chain to continue.');
}

async function sameWallet(account) {
  const [now] = await wallet.provider.request({ method: 'eth_accounts' });
  if (now?.toLowerCase() !== account.toLowerCase()) throw new Error('The wallet account changed. Review it again.');
  await useChain();
}
/** Signs an order. This sends no transaction. */
export async function signOrder(typed, account) {
  await sameWallet(account);
  return wallet.provider.request({ method: 'eth_signTypedData_v4', params: [account, JSON.stringify(typed)] });
}
/** Signs a short text, used to sign in. */
export async function signText(text, account) {
  await sameWallet(account);
  const hex = `0x${[...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  return wallet.provider.request({ method: 'personal_sign', params: [hex, account] });
}
/** Sends one transaction, after checking that the wallet is still on the reviewed account and chain. The chain
 * id goes along, so a wallet that switches networks while its prompt is open refuses instead of sending. */
export async function send(tx, account) {
  await sameWallet(account);
  return wallet.provider.request({ method: 'eth_sendTransaction', params: [{ from: account, chainId: CHAIN.chainId, ...tx }] });
}
export const walletError = (e) => (e?.code === 4001 ? 'Cancelled in the wallet. Nothing was sent for this step.' : e?.message ?? 'The wallet did not answer.');
