// What every page that places signed orders shares: signing in, funding, and waiting for a transaction.
import { api } from './common.js';
import { send, signText } from './wallet.js';
import { checkFundingStep } from './guard.js';

export const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Orders are private to their wallet. One signature opens them in this browser for a week.
const SESSION = 'ponspan.session.';
export const session = (account) => { try { const s = JSON.parse(localStorage.getItem(SESSION + account.toLowerCase())); return s?.until * 1000 > Date.now() + 60_000 ? s : null; } catch { return null; } };
export const dropSession = (account) => localStorage.removeItem(SESSION + account.toLowerCase());
export const orderApi = (path, account) => { const s = session(account); return api(path, s ? { headers: { authorization: `Bearer ${s.token}` } } : undefined); };
export async function openSession(account, say) {
  const { at, message } = await api(`session?account=${account}`);
  if (!message.toLowerCase().startsWith(`${location.host} wants you to sign in with your ethereum account:\n${account}\n`.toLowerCase())) throw new Error('The sign-in text does not match this site. Nothing was signed.');
  say('Sign in with your wallet. This costs nothing…');
  const signature = await signText(message, account);
  const s = await api('session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account, at, signature }) });
  localStorage.setItem(SESSION + account.toLowerCase(), JSON.stringify(s));
}

export async function confirmed(hash, what) {
  for (let i = 0; i < 60; i++) {
    const r = await api(`receipt?hash=${hash}`).catch(() => null);
    if (r?.status === 'success') return;
    if (r?.status === 'failed') throw new Error(`${what} failed on chain. Only gas was spent.`);
    await pause(2000);
  }
  throw new Error(`${what} is still pending. Check your wallet before you try again.`);
}

/** Wraps and approves until the orders can be filled. Each step is asked for once. */
export async function fund({ account, token, params, contract, say }) {
  const seen = new Set();
  for (;;) {
    say('Checking what your wallet still needs…');
    const step = await orderApi(`orders/step?${new URLSearchParams({ account, ...params })}`, account);
    if (step.kind === 'ready') return;
    checkFundingStep(step, { token, contract });
    if (seen.has(step.kind)) throw new Error('The approval in your wallet was lower than needed. The order was not placed.');
    seen.add(step.kind);
    const [ask, name] = { wrap: ['Wrap ETH in your wallet…', 'Wrapping'], approve: ['Approve the token in your wallet…', 'The approval'], permit: ['Allow the order contract to spend this amount…', 'The approval'] }[step.kind];
    say(ask);
    const hash = await send(step.tx, account);
    say('Sent. Waiting for confirmation…');
    await confirmed(hash, name);
  }
}
