// Limits how much one visitor can ask of the API. The counts live in this process, so a host that runs several
// copies allows that many times more. It stops one address from using up the shared chain and price quotas.
const WINDOW = 60_000, MAX_VISITORS = 20_000;
export const LIMITS = { read: 480, write: 30 }; // an open trade page uses about 60 reads a minute

/** One household or phone gets one count: an IPv6 visitor can switch freely inside its /64. */
export function visitor(ip) {
  if (!ip?.includes(':') || /^::ffff:\d+\./i.test(ip)) return ip ?? '';
  const [head, tail] = ip.toLowerCase().split('::'), left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const full = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':');
}

export function createLimiter(now = Date.now) {
  let counts = new Map(), started = now();
  /** Seconds to wait, or 0 when the request may go ahead. */
  return (ip, kind) => {
    const t = now();
    if (t - started >= WINDOW || counts.size > MAX_VISITORS) { counts = new Map(); started = t; }
    const key = `${kind}:${visitor(ip)}`, n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return n > LIMITS[kind] ? Math.max(1, Math.ceil((started + WINDOW - t) / 1000)) : 0;
  };
}
