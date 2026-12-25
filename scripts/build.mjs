// Collects the static site into dist/ for hosts that serve files themselves.
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { FILES, ROOT } from '../server/index.js';

const out = path.join(ROOT, 'dist');
await rm(out, { recursive: true, force: true });
await cp(path.join(ROOT, 'public'), out, { recursive: true });
for (const [url, file] of Object.entries(FILES)) {
  if (file.startsWith('public/')) continue;
  const to = path.join(out, url);
  await mkdir(path.dirname(to), { recursive: true });
  await cp(path.isAbsolute(file) ? file : path.join(ROOT, file), to);
}
