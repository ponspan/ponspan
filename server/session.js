// Sign-in for reading orders. Open orders show prices and sizes, so only the wallet that owns them may list them.
// The wallet signs a short text once; the server answers with a token that expires. Nothing is stored here.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getAddress, isAddress, verifyMessage } from 'viem';
import { client } from './pons.js';

const SECRET = process.env.KEEPER_TOKEN || '';
const DAYS = 7, FRESH = 300; // the token lasts a week, a signature can be exchanged for five minutes
const fail = (status, message) => Object.assign(new Error(message), { status });
const seconds = () => Math.floor(Date.now() / 1000);
const mac = (text) => createHmac('sha256', SECRET).update(`ponspan-session:${text}`).digest('hex');

/** EIP-4361 text, so wallets can warn when another site asks for it. */
export function message(host, account, at) {
  account = getAddress(account);
  const scheme = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? 'http' : 'https';
  return `${host} wants you to sign in with your Ethereum account:\n${account}\n\nShow my Ponspan orders in this browser. This costs nothing and moves no funds.\n\nURI: ${scheme}://${host}\nVersion: 1\nChain ID: 4663\nNonce: ${mac(`nonce:${host}:${account}:${at}`).slice(0, 24)}\nIssued At: ${new Date(at * 1000).toISOString()}\nExpiration Time: ${new Date((at + FRESH) * 1000).toISOString()}`;
}
export function begin(host, account, at = seconds()) { return { at, message: message(host, account, at) }; }

export async function finish(host, { account, at, signature }) {
  if (!isAddress(account ?? '') || !Number.isInteger(at) || !/^0x([0-9a-f]{2}){1,2048}$/i.test(signature ?? '')) throw fail(400, 'The sign-in is not valid.');
  if (at > seconds() + 5 || seconds() - at > FRESH) throw fail(401, 'The sign-in took too long. Try again.');
  const who = account.toLowerCase(), check = { address: who, message: message(host, who, at), signature };
  // The first check covers ordinary wallets without the chain; the second asks a smart wallet's own contract.
  const ok = (await verifyMessage(check).catch(() => false)) || (await client.verifyMessage(check).catch(() => false));
  if (!ok) throw fail(401, 'The signature does not match this wallet.');
  const until = seconds() + DAYS * 86400;
  return { token: `${until}.${mac(`${who}:${until}`)}`, until };
}

/** Throws unless the request carries a live token for this account. */
export function needSession(req, account) {
  if (!SECRET) return; // a local copy whose keeper only listens on this machine
  const [, until, sig] = /^Bearer (\d{10})\.([0-9a-f]{64})$/.exec(req.headers.authorization ?? '') ?? [];
  const good = sig && Number(until) > seconds() && timingSafeEqual(Buffer.from(sig), Buffer.from(mac(`${account.toLowerCase()}:${until}`)));
  if (!good) throw fail(401, 'Sign in with your wallet to see its orders.');
}
export const required = Boolean(SECRET);
