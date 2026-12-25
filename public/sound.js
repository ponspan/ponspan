// Small kitchen-and-pixel sounds, made on the spot: no audio files. Browsers only allow sound after a click.
const KEY = 'ponspan.muted';
let ctx = null;
export const muted = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };
export const setMuted = (on) => { try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* not remembered */ } };

function note(freq, at, length, { type = 'triangle', to = freq, volume = 0.07 } = {}) {
  const o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime + at;
  o.type = type; o.frequency.setValueAtTime(freq, t); o.frequency.exponentialRampToValueAtTime(to, t + length);
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(volume, t + 0.008); g.gain.exponentialRampToValueAtTime(0.0001, t + length);
  o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + length + 0.02);
}
// Each menu has its own pitch, so moving through them plays a little tune.
const TUNE = { '/': 523, '/trade': 587, '/stocks': 659, '/perps': 784, '/launch': 880 };
function ready() {
  if (muted() || !(window.AudioContext ?? window.webkitAudioContext)) return false;
  ctx ??= new (window.AudioContext ?? window.webkitAudioContext)();
  if (ctx.state === 'suspended') ctx.resume();
  return true;
}
/** A bubble pop, then two pixel blips. Under 200 ms, so it ends before the next page opens. */
export function menuSound(path) {
  if (!ready()) return;
  const f = TUNE[path] ?? 494;
  note(f / 2, 0, 0.08, { type: 'sine', to: f * 1.1, volume: 0.13 });
  note(f, 0.06, 0.05, { type: 'square', volume: 0.025 }); note(f * 1.5, 0.11, 0.08, { type: 'square', volume: 0.025 });
}
/** The pan being tapped, for turning sound on. */
export function pan() { if (ready()) { note(1180, 0, 0.35, { type: 'sine', volume: 0.07 }); note(2790, 0, 0.18, { type: 'sine', volume: 0.03 }); } }
