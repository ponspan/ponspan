// Creates the keeper's own wallet key and access token in .env.keeper, which git ignores. Neither is printed.
// Run it yourself: npm run keeper:setup
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const file = process.env.KEEPER_ENV || path.join(import.meta.dirname, '..', '.env.keeper'), contract = process.argv[2] ?? '';
if (!isAddress(contract)) { console.error('Pakai: npm run keeper:setup -- 0xALAMAT_KONTRAK'); process.exit(1); }
if (existsSync(file)) { console.error(`${file} sudah ada. Pindahkan dulu kalau memang mau membuat kunci baru.`); process.exit(1); }
const key = generatePrivateKey();
writeFileSync(file, `ORDERS_ADDRESS=${contract}\nKEEPER_KEY=${key}\nKEEPER_TOKEN=${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
console.log(`Tersimpan di ${file}. Jangan kirim isinya ke siapa pun.\nAlamat keeper (publik, isi sedikit ETH untuk gas): ${privateKeyToAccount(key).address}`);
