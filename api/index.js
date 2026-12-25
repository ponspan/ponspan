// Vercel entry point. The site itself is static (see scripts/build.mjs); only /api runs here.
export { handle as default } from '../server/index.js';
