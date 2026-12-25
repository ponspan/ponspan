// Header and footer. Loaded as render-blocking so both are there from the first frame.
import { header, footer, h, $ } from './common.js';
import { muted, setMuted, menuSound, pan } from './sound.js';
const here = location.pathname.replace(/\/$/, '') || '/', root = document.documentElement;
header(here);
footer();

const sound = h('button', { class: 'sound', type: 'button', 'aria-label': 'Sound effects' });
const paint = () => { sound.setAttribute('aria-pressed', String(!muted())); sound.textContent = muted() ? 'Sound off' : 'Sound on'; };
sound.addEventListener('click', () => { setMuted(!muted()); paint(); pan(); });
paint(); $('footer .wrap').append(sound);

const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
const store = { get: (k) => { try { return sessionStorage.getItem(k); } catch { return '1'; } }, set: (k) => { try { sessionStorage.setItem(k, '1'); } catch { /* shows again next time */ } } };

// Opening: once per visit, the pan drops in, code pops out of it, and the page opens around it. Any input skips it.
if (!still && !store.get('ponspan.opened')) {
  store.set('ponspan.opened');
  const el = h('div', { class: 'opening', 'aria-hidden': 'true' }), end = () => { root.classList.remove('opening-on'); el.remove(); };
  root.classList.add('opening-on'); document.body.append(el);
  fetch('/mark.svg').then((r) => r.text()).then((t) => {
    el.append(document.importNode(new DOMParser().parseFromString(t, 'image/svg+xml').documentElement, true)); el.classList.add('play');
    setTimeout(() => root.classList.remove('opening-on'), 950); // the page moves in while the opening lifts
    setTimeout(end, 1500);
  }).catch(end);
  setTimeout(end, 3000); // a slow connection never holds the page back
  for (const type of ['pointerdown', 'keydown', 'wheel']) addEventListener(type, end, { once: true, passive: true });
}

const mark = (link, path) => (link.pathname === path ? link.setAttribute('aria-current', 'page') : link.removeAttribute('aria-current'));

// Between menus: the current page steps out with a pop, then the next one sweeps in (see Motion in style.css).
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href]');
  if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target) return;
  if (a.origin !== location.origin || a.pathname === location.pathname) return;
  menuSound(a.pathname);
  if (still && muted()) return;
  e.preventDefault();
  for (const l of document.querySelectorAll('nav a')) mark(l, a.pathname);
  if (!still) root.classList.add('leaving');
  setTimeout(() => { location.href = a.href; }, muted() ? 150 : 210);
});
// Coming back with the browser's Back button can restore the page exactly as it was left.
addEventListener('pageshow', (e) => {
  if (!e.persisted) return;
  root.classList.remove('leaving');
  for (const l of document.querySelectorAll('nav a')) mark(l, location.pathname);
});
