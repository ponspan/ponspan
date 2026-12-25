#!/bin/bash
# Puts the keeper on Fly.io. Run it yourself after `fly auth login`: npm run keeper:fly
# Safe to run again: the app and volume are only created once. Secrets go straight from .env.keeper to Fly and are never printed.
set -euo pipefail
cd "$(dirname "$0")/.."
APP=$(sed -n 's/^app = "\(.*\)"/\1/p' fly.toml)
REGION=$(sed -n 's/^primary_region = "\([a-z]*\)".*/\1/p' fly.toml)
[ -f .env.keeper ] || { echo "Berkas .env.keeper belum ada. Jalankan keeper:setup dulu."; exit 1; }
fly auth whoami >/dev/null 2>&1 || { echo "Belum masuk ke Fly. Jalankan: fly auth login"; exit 1; }

if ! fly status -a "$APP" >/dev/null 2>&1; then
  fly apps create "$APP" || { echo "Nama $APP tidak bisa dibuat. Baca pesan di atas."; exit 1; }
fi
VOLUMES=$(fly volumes list -a "$APP" --json)
if ! grep -q '"keeper_data"' <<< "$VOLUMES"; then
  fly volumes create keeper_data -a "$APP" -r "$REGION" -s 1 --yes
fi
fly secrets import -a "$APP" --stage < .env.keeper
fly deploy -a "$APP" --ha=false
echo
curl -fsS -m 30 --retry 5 --retry-all-errors --doh-url https://1.1.1.1/dns-query "https://$APP.fly.dev/health" && echo " Server order hidup." || { echo "Server belum menjawab. Kirim pesan di atas ke Claude."; exit 1; }
echo "Alamat untuk Claude: https://$APP.fly.dev"
