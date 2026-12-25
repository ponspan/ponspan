/** Tiny element builder. Text always goes through text nodes, since token names are untrusted. */
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
}
/** replaceChildren that skips the falsy values conditional markup leaves behind. */
export const fill = (el, ...kids) => el.replaceChildren(...kids.flat().filter((x) => x != null && x !== false));
export const $ = (s, r = document) => r.querySelector(s);

export async function api(path, init) {
  let res;
  try { res = await fetch(`/api/${path}`, init); } catch { throw new Error('The Ponspan server is not reachable.'); }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(body?.error ?? 'Something went wrong. Try again.'), { status: res.status });
  return body;
}

const SUB = '₀₁₂₃₄₅₆₇₈₉';
/** $0.00000261 prints as $0.0₅2610: the subscript counts the zeros. */
export function price(n) {
  if (n == null || !Number.isFinite(n)) return '–';
  if (n === 0) return '$0';
  const abs = Math.abs(n);
  if (abs >= 1) return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const zeros = Math.floor(-Math.log10(abs) + 1e-12);
  if (zeros < 4) return `$${n.toFixed(zeros + 4)}`;
  const digits = Math.round(abs * 10 ** (zeros + 4)).toString().slice(0, 4);
  return `${n < 0 ? '-' : ''}$0.0${[...String(zeros)].map((d) => SUB[d]).join('')}${digits}`;
}
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
export const big = (n) => (n == null ? '–' : compact.format(n));
export const usd = (n) => (n == null ? '–' : Math.abs(n) >= 1e5 ? `$${compact.format(n)}` : `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
export const pct = (n) => (n == null ? '–' : `${n > 0 ? '+' : ''}${Math.abs(n) >= 1000 ? compact.format(n) : n.toFixed(2)}%`);
export const tone = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : '');
export function ago(t) {
  const s = Math.max(0, (Date.now() - new Date(t)) / 1000);
  return s < 60 ? `${Math.floor(s)}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}
export const symbolOf = (q) => (q.symbol === 'WETH' ? 'ETH' : q.symbol);

export function logo(token, size = 28) {
  const letter = h('span', { class: 'coin', style: `--s:${size}px`, 'aria-hidden': 'true' }, [...(token.symbol || '?')][0].toUpperCase());
  if (token.image) letter.append(h('img', { src: token.image, alt: '', loading: 'lazy', onerror: (e) => e.target.remove() }));
  return letter;
}

const SOCIAL = [
  { name: 'X', url: 'https://x.com/usePonspan', icon: 'M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z' },
  { name: 'GitHub', url: 'https://github.com/ponspan', icon: 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12' },
];
function icon(d) {
  const make = (tag, a) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in a) e.setAttribute(k, a[k]); return e; };
  const svg = make('svg', { viewBox: '0 0 24 24', width: 17, height: 17, fill: 'currentColor', 'aria-hidden': 'true' });
  svg.append(make('path', { d }));
  return svg;
}
const social = () => h('div', { class: 'social' }, SOCIAL.map((s) => h('a', { href: s.url, target: '_blank', rel: 'noopener', 'aria-label': `Ponspan on ${s.name}` }, icon(s.icon))));

export function footer() {
  const f = $('footer');
  f.append(h('div', { class: 'wrap' }, h('span', {}, '© 2026 Ponspan Strategy LLC'), h('span', {}, 'An independent prototype, not affiliated with Pons.'), h('a', { href: '/terms#risks' }, 'Risks'), h('a', { href: '/terms#terms' }, 'Terms'), h('a', { href: '/terms#privacy' }, 'Privacy'), h('a', { href: 'https://docs.ponsfamily.com' }, 'Pons docs'), social()));
}
const TOKEN = 'https://ponsfamily.com/launchpad/0xee3484630cc4fd204a08a66c4d9cab8514b3e434';

export function header(active) {
  const link = (href, text) => h('a', { href, 'aria-current': active === href ? 'page' : null }, text);
  $('header').append(
    h('a', { class: 'brand', href: '/' }, h('img', { src: '/mark.svg', alt: '', width: 42, height: 32 }), 'ponspan'),
    h('nav', { 'aria-label': 'Main' }, link('/', 'Home'), link('/trade', 'Trade'), link('/stocks', 'Stocks'), link('/perps', 'Perpetuals'), link('/launch', 'Launch')),
    h('a', { class: 'token', href: TOKEN, target: '_blank', rel: 'noopener', 'aria-label': 'Buy $PONSPAN on Pons' }, h('span', {}, '$PONSPAN')),
    active === '/trade' ? h('button', { class: 'btn small', id: 'wallet', hidden: true }, 'Connect wallet') : h('a', { class: 'btn small', href: '/trade' }, 'Open terminal'),
  );
}
