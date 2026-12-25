// Signed orders on disk. Losing this file cancels nothing on chain, but nobody would fill the orders any more.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseOrder, toJson } from './orders.js';

export function openStore(file) {
  const orders = new Map();
  try {
    for (const r of JSON.parse(readFileSync(file, 'utf8'))) orders.set(r.hash, { ...r, order: parseOrder(r.order) });
  } catch (e) { if (e.code !== 'ENOENT') throw e; } // a damaged file stops the keeper instead of being overwritten
  const save = () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, toJson([...orders.values()]), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  return {
    get: (hash) => orders.get(hash),
    all: () => [...orders.values()],
    open: () => [...orders.values()].filter((r) => r.status === 'open'),
    put(record) { orders.set(record.hash, record); save(); },
    patch(hash, change) {
      const r = orders.get(hash);
      if (Object.keys(change).every((k) => toJson(r[k]) === toJson(change[k]))) return;
      Object.assign(r, change); save();
    },
  };
}
