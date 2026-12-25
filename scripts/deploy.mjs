// Local page that lets your own wallet deploy PonspanOrders. No private key is read, asked for or stored here:
// the page hands the wallet one transaction, and you approve it there. Run: npm run deploy:contract
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { encodeAbiParameters, numberToHex, parseAbiParameters } from 'viem';
import { client, RPC_URL } from '../server/pons.js';
import { PERMIT2 } from '../server/swap.js';
import { CHAIN_ID, WETH } from '../keeper/orders.js';

const root = path.join(import.meta.dirname, '..'), PORT = Number(process.env.DEPLOY_PORT) || 4667;
const POOL_MANAGER = '0x8366a39CC670B4001A1121B8F6A443A643e40951';
const file = path.join(root, '.forge/out/PonspanOrders.sol/PonspanOrders.json');
if (!existsSync(file)) { console.error('Build the contract first: forge build'); process.exit(1); }
const artifact = JSON.parse(readFileSync(file));
if ((await client.getChainId()) !== CHAIN_ID) { console.error(`The RPC is not chain ${CHAIN_ID}.`); process.exit(1); }
for (const [name, address] of Object.entries({ POOL_MANAGER, PERMIT2, WETH })) if (!(await client.getCode({ address }))) { console.error(`${name} has no code on this chain.`); process.exit(1); }

const args = [POOL_MANAGER, PERMIT2, WETH];
const data = artifact.bytecode.object + encodeAbiParameters(parseAbiParameters('address, address, address'), args).slice(2);
const getters = [['poolManager', POOL_MANAGER], ['permit2', PERMIT2], ['weth', WETH]];

/** The code on chain has to be this build, with these three addresses filled in. */
async function check(hash) {
  const r = await client.getTransactionReceipt({ hash }).catch(() => null);
  if (!r) return { status: 'pending' };
  if (r.status !== 'success' || !r.contractAddress) return { status: 'failed' };
  const code = (await client.getCode({ address: r.contractAddress })).slice(2).toLowerCase();
  let want = artifact.deployedBytecode.object.slice(2).toLowerCase(), got = code;
  for (const { start, length } of Object.values(artifact.deployedBytecode.immutableReferences).flat()) {
    const blank = (s) => s.slice(0, start * 2) + '0'.repeat(length * 2) + s.slice((start + length) * 2);
    want = blank(want); got = blank(got);
  }
  const values = await Promise.all(getters.map(([functionName]) => client.readContract({ address: r.contractAddress, abi: artifact.abi, functionName })));
  const ok = got === want && values.every((v, i) => v.toLowerCase() === getters[i][1].toLowerCase());
  return { status: ok ? 'verified' : 'mismatch', address: r.contractAddress, gasUsed: String(r.gasUsed) };
}

const CSS = 'body{font:16px/1.55 system-ui;background:#10131a;color:#e6e9ee;max-width:620px;margin:56px auto;padding:0 20px}h1{font:400 44px/1 Georgia,serif;margin:0 0 18px}p,li{color:#a3adbd}button{font:600 16px system-ui;padding:14px 22px;border:0;border-radius:12px;background:#5b9dff;color:#08101e;cursor:pointer}button:disabled{opacity:.5}label{display:flex;gap:10px;margin:22px 0;color:#e6e9ee}code{font:14px ui-monospace,monospace;color:#e6e9ee;overflow-wrap:anywhere}#msg{min-height:26px;color:#e6e9ee}';
const PAGE = `<!doctype html><html lang="id"><meta charset="utf-8"><title>Deploy PonspanOrders</title><link rel="stylesheet" href="/page.css">
<h1>Deploy kontrak order</h1>
<p>Wallet kamu akan mengirim satu transaksi yang membuat kontrak <code>PonspanOrders</code> di Robinhood Chain (4663). Hanya gas yang dibayar. Halaman ini tidak pernah meminta private key atau seed phrase.</p>
<p>Perkiraan gas: <code id="gas">menghitung…</code></p>
<label><input type="checkbox" id="ok"> Saya paham kontrak ini belum diaudit pihak lain dan tidak bisa diubah setelah di-deploy.</label>
<button id="go" disabled>Hubungkan wallet dan deploy</button><p id="msg" role="status"></p><script type="module" src="/page.js"></script></html>`;
const SCRIPT = `const $=(s)=>document.querySelector(s),say=(t)=>{$('#msg').textContent=t};
const wallets=[];addEventListener('eip6963:announceProvider',(e)=>{if(!wallets.some((w)=>w.info.uuid===e.detail.info.uuid))wallets.push(e.detail)});dispatchEvent(new Event('eip6963:requestProvider'));
const get=async(u)=>{const r=await fetch(u),b=await r.json();if(!r.ok)throw new Error(b.error);return b};
get('/tx').then((t)=>{$('#gas').textContent=t.gas+' gas, sekitar '+t.eth+' ETH'}).catch((e)=>{$('#gas').textContent=e.message});
$('#ok').onchange=()=>{$('#go').disabled=!$('#ok').checked};
$('#go').onclick=async()=>{$('#go').disabled=true;try{
 let w=wallets[0]?.provider??window.ethereum;
 if(wallets.length>1){const n=prompt('Pilih wallet:\\n'+wallets.map((x,i)=>(i+1)+'. '+x.info.name).join('\\n'),'1');if(!wallets[n-1])throw new Error('Dibatalkan.');w=wallets[n-1].provider}
 if(!w)throw new Error('Wallet tidak ditemukan. Buka halaman ini di browser yang punya ekstensi wallet.');
 const [from]=await w.request({method:'eth_requestAccounts'}),on=async()=>Number(await w.request({method:'eth_chainId'}))===4663;
 if(!await on())await w.request({method:'wallet_switchEthereumChain',params:[{chainId:'0x1237'}]});
 if(!await on())throw new Error('Pindahkan wallet ke Robinhood Chain dulu.');
 const t=await get('/tx');say('Setujui transaksi di wallet kamu…');
 const hash=await w.request({method:'eth_sendTransaction',params:[{from,chainId:'0x1237',value:'0x0',data:t.data,gas:t.gasHex}]});
 say('Terkirim: '+hash+'. Menunggu konfirmasi…');let r;
 for(let i=0;i<90;i++){r=await get('/check?hash='+hash).catch(()=>null);if(r&&r.status!=='pending')break;await new Promise((f)=>setTimeout(f,2000))}
 if(r?.status==='verified')say('Berhasil, dan kodenya cocok dengan build ini. Alamat kontrak: '+r.address+'. Kirim alamat ini ke Claude (alamat bersifat publik, aman).');
 else say(r?.status==='failed'?'Transaksi gagal di chain. Hanya gas yang terpakai.':r?.status==='mismatch'?'Kode di chain tidak cocok. Jangan dipakai: '+r.address:'Belum terkonfirmasi. Cek transaksi di wallet sebelum mencoba lagi, supaya tidak deploy dua kali.');
}catch(e){say(e.code===4001?'Dibatalkan di wallet. Tidak ada yang terkirim.':e.message);$('#go').disabled=false}};`;

http.createServer(async (req, res) => {
  const send = (code, body, type) => res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'" }).end(body);
  const json = (code, v) => send(code, JSON.stringify(v), 'application/json');
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) return json(421, { error: 'Local only.' });
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/') return send(200, PAGE, 'text/html; charset=utf-8');
    if (url.pathname === '/page.js') return send(200, SCRIPT, 'text/javascript');
    if (url.pathname === '/page.css') return send(200, CSS, 'text/css');
    if (url.pathname === '/tx') {
      const [estimate, block] = await Promise.all([client.estimateGas({ account: '0x00000000000000000000000000000000000a11ce', data }), client.getBlock()]);
      const gas = (estimate * 12n) / 10n;
      return json(200, { data, gas: String(gas), gasHex: numberToHex(gas), eth: (Number(gas * block.baseFeePerGas) / 1e18).toFixed(6) });
    }
    if (url.pathname === '/check' && /^0x[0-9a-f]{64}$/i.test(url.searchParams.get('hash') ?? '')) return json(200, await check(url.searchParams.get('hash')));
    json(404, { error: 'Not found.' });
  } catch (e) { json(503, { error: e.shortMessage ?? 'Chain tidak menjawab. Coba lagi.' }); }
}).listen(PORT, '127.0.0.1', () => console.log(`Buka http://localhost:${PORT} di browser yang punya wallet kamu.  (rpc ${RPC_URL})`));
