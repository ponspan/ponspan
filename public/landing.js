import { mountBridge } from './ascii.js';
import { $, h, api, logo, usd } from './common.js';

mountBridge($('.hero canvas')).catch((e) => console.warn('Bridge not drawn:', e));

const rows = $('#rows');
api('markets').then((pools) => {
  const row = (v, label) => {
    const top = pools.filter((p) => p.version === v).slice(0, 3);
    return top.length && h('div', {}, h('span', { class: 'k' }, label), top.map((p) =>
      h('a', { href: `/trade?pool=${p.id}` }, logo(p.token, 22), h('span', {}, p.token.symbol))));
  };
  const vol = pools.reduce((s, p) => s + (p.volume24h ?? 0), 0);
  rows.append(...[row('v3', 'Pons v3'), row('v2', 'Pons v2')].filter(Boolean), h('p', {}, `${usd(vol)} traded in 24h across the ${pools.length} busiest pools`));
}).catch(() => rows.append(h('p', {}, 'Live pools could not be loaded.')));

let ordersOpen = false;
// Order type illustrations: one made-up price path per type, with the levels that matter.
const DEMOS = [
  ['Market', 'Fills now at the quoted price. If the full cost, fees included, is above your cap, nothing happens.', [[0, 60], [18, 72], [34, 58], [52, 80], [70, 74], [100, 96]], { fills: [[52, 80]] }],
  ['Limit', 'Waits for your price or better. Buy a dip or sell a rally without watching the chart.', [[0, 130], [16, 118], [28, 134], [44, 96], [58, 62], [74, 88], [100, 124]], { line: 62, fills: [[58, 62]] }],
  ['TWAP', 'Splits one order into equal slices over time, so a thin pool is not hit all at once.', [[0, 70], [15, 92], [30, 78], [45, 104], [60, 90], [80, 118], [100, 108]], { fills: [[8, 82], [22.5, 85], [37.5, 91], [52.5, 97], [67, 100], [82, 117]] }],
];
const NS = 'http://www.w3.org/2000/svg';
const s = (tag, a) => { const e = document.createElementNS(NS, tag); for (const k in a) e.setAttribute(k, a[k]); return e; };
const X = (x) => 10 + x * 7.8, Y = (y) => 290 - y * 1.7;
function show(i) {
  const [name, text, pts, o] = DEMOS[i];
  const svg = s('svg', { viewBox: '0 0 800 300', role: 'img', 'aria-label': `${name} order example` });
  for (let y = 30; y < 300; y += 52) svg.append(s('line', { x1: 0, x2: 800, y1: y, y2: y, stroke: '#1d2330' }));
  if (o.line) svg.append(s('line', { x1: 0, x2: 800, y1: Y(o.line), y2: Y(o.line), stroke: '#5b9dff', 'stroke-dasharray': '3 6' }));
  const path = (p) => p.map(([x, y], j) => `${j ? 'L' : 'M'}${X(x)} ${Y(y)}`).join('');
  svg.append(s('path', { d: path(pts), stroke: '#c9d1dd', 'stroke-width': 2, 'stroke-linejoin': 'round', fill: 'none' }));
  for (const [x, y] of o.fills) svg.append(s('circle', { cx: X(x), cy: Y(y), r: 7, fill: '#10131a', stroke: '#5b9dff', 'stroke-width': 3 }));
  svg.querySelector('path:last-of-type').setAttribute('pathLength', 1);
  svg.querySelector('path:last-of-type').classList.add('trace');
  $('#demo').replaceChildren(svg, h('p', {}, text, i > 0 && !ordersOpen && h('span', { class: 'soon' }, ' Not open yet: it needs the order contract, which is not deployed.')));
  [...$('#types').children].forEach((b, j) => { b.setAttribute('aria-selected', i === j); b.tabIndex = i === j ? 0 : -1; });
}
$('#types').append(...DEMOS.map(([name], i) => h('button', { role: 'tab', 'aria-controls': 'demo', onclick: () => show(i) }, name)));
$('#types').addEventListener('keydown', (e) => {
  const d = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
  if (!d) return;
  e.preventDefault();
  const tabs = [...$('#types').children], n = (tabs.indexOf(document.activeElement) + d + tabs.length) % tabs.length;
  show(n); tabs[n].focus();
});
show(0);
api('orders/info').then((i) => { ordersOpen = i.enabled; if (ordersOpen) show([...$('#types').children].findIndex((b) => b.getAttribute('aria-selected') === 'true')); }).catch(() => {});
