#!/usr/bin/env node
// READ-ONLY check of the Incentiv (eip155:24101) USDC lane. No signing, no sending, no keys, no .env.
//   node scripts/incentiv-check.mjs [0xAddressToCheckBalanceOf]
// Env (all optional): INCENTIV_FACILITATOR_URL, INCENTIV_RPC_URL, INCENTIV_USDC_ADDRESS
// Reads: facilitator GET /health and GET /supported; chain id, and USDC symbol / decimals / totalSupply / balanceOf via eth_call.
const FACILITATOR = (process.env.INCENTIV_FACILITATOR_URL || 'https://x402.incentiv.io').replace(/\/+$/, '');
const RPC = process.env.INCENTIV_RPC_URL || 'https://rpc.incentiv.io';
const USDC = process.env.INCENTIV_USDC_ADDRESS || '0x16e43840d8D79896A389a3De85aB0B0210C05685';
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const holder = process.argv[2];
if (holder !== undefined && !ADDR.test(holder)) { console.error('argument must be a 0x address (40 hex chars)'); process.exit(2); }
if (!ADDR.test(USDC)) { console.error('INCENTIV_USDC_ADDRESS is not a 0x address'); process.exit(2); }

let failures = 0;
const out = (k, v) => console.log(k.padEnd(28) + v);
const fail = (k, e) => { failures++; out(k, 'ERROR ' + String(e && e.message || e).slice(0, 120)); };
async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* leave null */ }
  return { status: r.status, json };
}
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  if (j.error) throw new Error(method + ': ' + JSON.stringify(j.error));
  return j.result;
}
const call = (data) => rpc('eth_call', [{ to: USDC, data }, 'latest']);
const hexToStr = (h) => { // ABI-encoded string
  const b = Buffer.from(h.slice(2), 'hex'); const len = Number(BigInt('0x' + b.subarray(32, 64).toString('hex')));
  return b.subarray(64, 64 + len).toString('utf8');
};
const fmt = (raw, dec) => { const s = raw.toString().padStart(dec + 1, '0'); return s.slice(0, s.length - dec) + (dec ? '.' + s.slice(s.length - dec) : ''); };

console.log('Incentiv read-only check  ' + new Date().toISOString() + '\n');
out('facilitator', FACILITATOR); out('rpc', RPC); out('usdc contract', USDC);
try { const h = await getJson(FACILITATOR + '/health'); out('facilitator /health', h.status + ' ' + JSON.stringify(h.json)); if (h.status !== 200) failures++; } catch (e) { fail('facilitator /health', e); }
try { const s = await getJson(FACILITATOR + '/supported'); out('facilitator /supported', s.status + ' ' + JSON.stringify(s.json)); if (s.status !== 200) failures++; } catch (e) { fail('facilitator /supported', e); }
try { const id = Number(BigInt(await rpc('eth_chainId', []))); out('chain id', id + (id === 24101 ? '  (matches 24101)' : '  MISMATCH, expected 24101')); if (id !== 24101) failures++; } catch (e) { fail('chain id', e); }
let decimals = null;
try { const code = await rpc('eth_getCode', [USDC, 'latest']); out('contract has code', String(code && code !== '0x')); if (!code || code === '0x') failures++; } catch (e) { fail('contract code', e); }
try { out('symbol()', hexToStr(await call('0x95d89b41'))); } catch (e) { fail('symbol()', e); }
try { out('name()', hexToStr(await call('0x06fdde03'))); } catch (e) { fail('name()', e); }
try { decimals = Number(BigInt(await call('0x313ce567'))); out('decimals()', String(decimals) + (decimals === 6 ? '  (matches 6)' : '  MISMATCH, expected 6')); if (decimals !== 6) failures++; } catch (e) { fail('decimals()', e); }
try { const ts = BigInt(await call('0x18160ddd')); out('totalSupply()', ts.toString() + (decimals !== null ? '  = ' + fmt(ts, decimals) : '')); } catch (e) { fail('totalSupply()', e); }
if (holder) {
  try { const bal = BigInt(await call('0x70a08231' + holder.slice(2).toLowerCase().padStart(64, '0'))); out('USDC balanceOf', bal.toString() + (decimals !== null ? '  = ' + fmt(bal, decimals) : '')); } catch (e) { fail('USDC balanceOf', e); }
  try { out('CENT (native) balance', (BigInt(await rpc('eth_getBalance', [holder, 'latest'])) ).toString() + ' wei-units'); } catch (e) { fail('native balance', e); }
}
console.log('\n' + (failures ? failures + ' check(s) failed' : 'all checks passed') + '  (read-only: nothing was signed or sent)');
process.exit(failures ? 1 : 0);
