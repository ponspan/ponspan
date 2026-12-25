#!/bin/bash
# Points the live site at the hosted keeper, which opens limit and TWAP orders. Run it yourself: npm run keeper:site
# KEEPER_TOKEN goes straight from .env.keeper to Vercel and is never printed. KEEPER_KEY is not sent.
set -euo pipefail
cd "$(dirname "$0")/.."
APP=$(sed -n 's/^app = "\(.*\)"/\1/p' fly.toml)
URL="https://$APP.fly.dev"
value() { sed -n "s/^$1=//p" .env.keeper | tr -d '\n'; }
[ -f .env.keeper ] || { echo "Berkas .env.keeper belum ada."; exit 1; }
curl -fsS -m 30 --doh-url https://1.1.1.1/dns-query "$URL/health" >/dev/null || { echo "Server order di $URL belum menjawab. Situs tidak diubah."; exit 1; }
value ORDERS_ADDRESS | npx --yes vercel env add ORDERS_ADDRESS production --force
printf '%s' "$URL" | npx --yes vercel env add KEEPER_URL production --force
value KEEPER_TOKEN | npx --yes vercel env add KEEPER_TOKEN production --force
npx --yes vercel deploy --prod --yes >/dev/null
echo
curl -fsS -m 30 https://ponspan.com/api/orders/info
echo
echo "Selesai. Kabari Claude untuk diperiksa."
