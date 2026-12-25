# Order 24 jam: limit dan TWAP

Status: kontrak di-deploy 25 Desember 2026 di `0x17b5207a76671f8530f4d96dd890daeadc8aa8ba` (Robinhood Chain), dan kodenya cocok dengan build ini. **Belum diaudit pihak lain.** Keeper berjalan di Fly.io (`ponspan-keeper`), dan Limit/TWAP terbuka di ponspan.com sejak hari yang sama.

## Alur

1. Pengguna membungkus ETH menjadi WETH (untuk beli di pool ETH), lalu memberi izin Permit2 ke kontrak dengan jumlah dan masa berlaku terbatas.
2. Pengguna menandatangani order (EIP-712). Tidak ada transaksi dan tidak ada dana yang berpindah.
3. Keeper menyimpan order, memantau Quoter, dan memanggil `fill` saat slice jatuh tempo dan hasilnya cukup.
4. Kontrak menarik satu slice dari wallet, menukarnya di pool, lalu mengirim hasilnya langsung ke wallet. Kontrak tidak menyimpan dana di antara dua transaksi.

Limit adalah order dengan satu slice. Harga limit = `minOut / amountIn`, dihitung dari hasil bersih setelah semua fee, bukan dari harga spot.

## Yang dipaksa kontrak

| Risiko | Batas |
| - | - |
| Keeper nakal atau kuncinya bocor | Tidak bisa mengambil lebih dari `amountIn`, membayar di bawah `minOut`, mengganti pool atau penerima, atau mempercepat jadwal |
| Order diulang | Progres tercatat per hash; slice yang sama tidak bisa diisi dua kali |
| Pengguna berubah pikiran | `cancel` untuk satu order, `cancelAll` untuk semuanya. Mencabut izin Permit2 juga menghentikan order |
| Admin mengubah aturan | Tidak ada owner, upgrade, atau pause |
| Wallet pintar sengaja menggagalkan fill supaya keeper rugi gas | Keeper berhenti melayani wallet itu setelah 5 kegagalan di chain |
| Order tanpa dana menumpuk | Keeper menolak order yang slice pertamanya belum didanai, dan membatasi total order terbuka |
| Pool kehabisan likuiditas | Slice batal utuh, tidak terisi sebagian |

## Risiko yang tersisa

- **Lantai harga TWAP tetap.** `minOut` ditetapkan saat tanda tangan. Keeper jujur memasang minimum 1% di bawah quote terbaru, tetapi keeper yang bocor bisa mengisi sampai lantai itu dan mengambil selisihnya. Jangan memasang lantai terlalu longgar.
- **Satu keeper.** Kalau keeper mati, order menunggu sampai hidup lagi. Dana tetap aman di wallet.
- **Izin Permit2 dipakai bersama.** Halaman trade menghitung izin untuk semua order terbuka dan swap Market. Swap dari aplikasi lain tetap bisa menghabiskan saldo atau izin itu; tombol Fix memulihkan izinnya.
- **Pembatalan butuh gas** dan baru berlaku setelah transaksinya masuk chain.
- **Stop loss dan trailing belum ada.** Pemicunya harga spot, yang mudah digoyang di pool tipis. Perlu oracle TWAP hook Pons, dan itu hanya terdokumentasi untuk v3.
- **Aset quote** baru ETH dan USDG.
- **Skala.** Keeper memeriksa order satu per satu. Ratusan order terbuka butuh RPC berbayar dan pembacaan paralel.

## Biaya

Fee keeper ditandatangani per slice dan dibayar dari aset quote: minimum 0,00003 ETH atau 0,1 USDG. Satu `fill` terukur 200–310 ribu gas, sekitar 0,000007 ETH pada harga gas saat diuji (25 Desember 2026). Keeper menunggu kalau biaya maksimumnya melewati 0,00003 ETH. Fee WETH yang terkumpul (mulai 0,00015 ETH) ditukar keeper menjadi ETH untuk gas; fee USDG tetap berupa USDG.

## Menjalankan uji

    npm test                 # aturan order dan penyimpanan
    npm run test:contracts   # kontrak terhadap pool Pons asli di fork
    npm run test:fork        # keeper ujung ke ujung di anvil (jalankan test:contracts dulu)

Butuh Foundry di PATH. Semua transaksi hanya terjadi di salinan lokal.

## Mencoba di browser tanpa dana asli

    npm run fork             # http://localhost:4666, jalankan test:contracts dulu

Halaman ini memakai salinan lokal chain dan wallet tiruan. Wallet sungguhan sengaja tidak bisa tersambung di sana.

## Menjalankan keeper di server 24 jam

Lakukan setelah kontrak di-deploy. Private key hanya kamu yang pegang; jangan kirim ke chat mana pun.

1. `npm run keeper:setup -- 0x17b5207a76671f8530f4d96dd890daeadc8aa8ba` membuat wallet khusus keeper dan token di `.env.keeper` (diabaikan git). Yang dicetak hanya alamat publiknya.
2. Kirim sedikit ETH di Robinhood Chain ke alamat itu, misalnya 0,003 ETH. Jangan pakai wallet utama.
3. Jalankan `Dockerfile` di penyedia container: **satu instance saja**, volume permanen di `/data`, HTTPS, dan health check `/health`. Isi `ORDERS_ADDRESS`, `KEEPER_KEY`, `KEEPER_TOKEN` dari `.env.keeper` lewat menu secret mereka. Sebaiknya isi juga `RPC_URL` berbayar. Port mengikuti `PORT`.
   Di Fly.io semua itu dikerjakan `fly auth login` lalu `npm run keeper:fly` (`fly.toml`, `scripts/fly.sh`).
4. Di Vercel, isi `ORDERS_ADDRESS`, `KEEPER_TOKEN` (sama persis), dan `KEEPER_URL=https://...`, lalu deploy ulang. `KEEPER_KEY` jangan pernah masuk Vercel.
5. Pasang uptime monitor ke `/health/gas`. Alamat itu gagal kalau keeper berhenti atau gas di bawah 0,0003 ETH.

Dua keeper dengan kunci yang sama akan saling berebut nonce, jadi jangan menaikkan jumlah instance.

**Akses.** Tanpa `KEEPER_TOKEN`, keeper hanya menjawab komputer ini. Dengan token, semua permintaan selain `/health` harus membawanya, dan hanya server situs yang punya. Pengguna masuk dengan satu tanda tangan (EIP-4361, berlaku 7 hari) supaya order terbuka hanya terlihat oleh wallet pemiliknya. Mengganti token membuat semua orang masuk ulang. Total izin Permit2 tetap terlihat di chain.

Untuk mencoba tanpa mengirim apa pun: `ORDERS_ADDRESS=0x... npm run keeper` (tanpa `KEEPER_KEY`, hanya memantau).

Argumen deploy `PonspanOrders`: PoolManager `0x8366a39CC670B4001A1121B8F6A443A643e40951`, Permit2 `0x000000000022D473030F116dDEE9F6B43aC78BA3`, WETH `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73`.

## Deploy kontrak dari wallet sendiri

    npm run deploy:contract  # http://localhost:4667, buka di browser yang punya wallet

Halaman lokal itu menyerahkan satu transaksi ke wallet. Tidak ada private key yang diminta atau disimpan. Setelah terkonfirmasi, kode di chain dibandingkan dengan build ini.

## Sebelum dana asli

1. Audit independen terhadap `contracts/PonspanOrders.sol`. Berkasnya: AUDIT.md.
2. Deploy, verifikasi sumber, lalu uji dengan jumlah sangat kecil.
3. Jalankan keeper di server dengan langkah di atas.

Kontrak terverifikasi (exact match) di Blockscout sejak 25 Desember 2026; berkas masukannya `verify/PonspanOrders.standard.json`. Verifikasi bukan audit.
Halaman `/check` menguji semua jenis order dari satu wallet dengan jumlah kecil: satu tombol, tiap langkah disetujui di wallet.
