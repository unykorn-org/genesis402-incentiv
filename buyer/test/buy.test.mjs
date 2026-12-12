import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { buy, BuyerRefusal, parseUsdc, parseArgs } from '../lib.mjs';
import { startSeller, startFacilitator, startRpc, option, USDC, PAYTO } from './mock.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// Review 1211c I-2: buy() keeps a pending-purchase state file; these tests use a scratch one, never the user's home.
const STATE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'incentiv-buyer-state-')), 'pending.json');
const SIGNER = path.join(here, 'fixtures', 'signer.mjs');
const NO_GETSIGNER = path.join(here, 'fixtures', 'no-getsigner.mjs');

async function rig(accepts, sellerOpts = {}) {
  const fac = await startFacilitator();
  const rpc = await startRpc();
  const seller = await startSeller({ accepts, facilitatorUrl: fac.url, ...sellerOpts });
  globalThis.__signCalls = []; globalThis.__signerLoads = 0;
  return { fac, rpc, seller, url: seller.url + '/task', close: async () => { await fac.close(); await rpc.close(); await seller.close(); } };
}
const base = (r, extra = {}) => ({ url: r.url, maxUsdc: '0.01', rpcUrl: r.rpc.url, env: { INCENTIV_BUYER_SIGNER_MODULE: SIGNER }, stateFile: STATE, ...extra });
const refuses = async (p, code) => {
  await assert.rejects(p, (e) => { assert.ok(e instanceof BuyerRefusal, String(e)); assert.equal(e.code, code); return true; });
};

test('parseUsdc: exact decimal to atomic, rejects junk', () => {
  assert.equal(parseUsdc('0.01'), 10000n);
  assert.equal(parseUsdc('1'), 1000000n);
  assert.equal(parseUsdc('0.000001'), 1n);
  assert.throws(() => parseUsdc('0.0000001'));
  assert.throws(() => parseUsdc('-1'));
  assert.throws(() => parseUsdc('abc'));
});

test('parseArgs: no key-like flags are accepted', () => {
  assert.throws(() => parseArgs(['http://x', '--private-key', '0xabc']), /unknown/i);
  assert.throws(() => parseArgs(['http://x', '--key', '0xabc']), /unknown/i);
  const a = parseArgs(['http://x', '--max-usdc', '0.02', '--dry-run']);
  assert.equal(a.url, 'http://x'); assert.equal(a.maxUsdc, '0.02'); assert.equal(a.dryRun, true);
});

test('over-price refused: no payment, signer never loaded', async () => {
  const r = await rig([option({ amount: '20000' })]);
  try {
    await refuses(buy(base(r)), 'price_exceeds_max');
    assert.equal(r.seller.state.requests.length, 1);
    assert.equal(globalThis.__signerLoads, 0);
    assert.equal(r.rpc.state.calls.length, 0);
  } finally { await r.close(); }
});

test('wrong asset refused', async () => {
  const r = await rig([option({ asset: '0x3333333333333333333333333333333333333333' })]);
  try {
    await refuses(buy(base(r)), 'asset_mismatch');
    assert.equal(r.seller.state.requests.length, 1);
    assert.equal(globalThis.__signCalls.length, 0);
  } finally { await r.close(); }
});

test('wrong chain refused (no eip155:24101 option offered)', async () => {
  const r = await rig([option({ network: 'eip155:8453' })]);
  try {
    await refuses(buy(base(r)), 'no_incentiv_option');
    assert.equal(globalThis.__signCalls.length, 0);
  } finally { await r.close(); }
});

test('unsupported scheme (userop only) refused', async () => {
  const r = await rig([option({ scheme: 'incentiv-userop', extra: { entryPoint: '0x3eC61c5633BBD7Afa9144C6610930489736a72d4' } })]);
  try { await refuses(buy(base(r)), 'no_incentiv_option'); } finally { await r.close(); }
});

test('malformed payTo refused', async () => {
  const r = await rig([option({ payTo: '0xnothex' })]);
  try { await refuses(buy(base(r)), 'bad_payto'); } finally { await r.close(); }
});

test('no signer module refused, even with a key in env', async () => {
  const r = await rig([option()]);
  try {
    await refuses(buy(base(r, { env: { PRIVATE_KEY: '0x' + '11'.repeat(32), PAYER_KEY: '0x' + '22'.repeat(32) } })), 'signer_module_required');
    assert.equal(r.seller.state.requests.length, 1, 'only the challenge request, no payment');
    assert.equal(r.rpc.state.calls.length, 0);
  } finally { await r.close(); }
});

test('signer module without getSigner refused', async () => {
  const r = await rig([option()]);
  try { await refuses(buy(base(r, { env: { INCENTIV_BUYER_SIGNER_MODULE: NO_GETSIGNER } })), 'signer_module_invalid'); } finally { await r.close(); }
});

test('dry-run sends nothing: one challenge request, no rpc, no signer, prints the plan', async () => {
  const r = await rig([option()]);
  try {
    const out = await buy(base(r, { dryRun: true, env: {} }));
    assert.equal(out.dryRun, true);
    assert.equal(r.seller.state.requests.length, 1);
    assert.equal(r.seller.state.requests[0].hasPayment, false);
    assert.equal(r.rpc.state.calls.length, 0);
    assert.equal(r.fac.state.settles, 0);
    assert.equal(globalThis.__signerLoads, 0);
    assert.equal(out.plan.tx.to.toLowerCase(), USDC.toLowerCase());
    assert.equal(out.plan.tx.chainId, 24101);
    assert.equal(out.plan.tx.gas, 120000);
    assert.equal(out.plan.amountAtomic, '10000');
    assert.equal(out.plan.payTo, PAYTO);
    assert.ok(out.plan.tx.data.startsWith('0xa9059cbb'));
    assert.equal(out.plan.header, 'PAYMENT-SIGNATURE');
  } finally { await r.close(); }
});

test('happy path: exactly one payment signed, request retried once with the payment header', async () => {
  const r = await rig([option()]);
  try {
    const out = await buy(base(r));
    assert.equal(out.status, 200);
    assert.deepEqual(out.body, { ok: true, delivered: 'task-result' });
    assert.equal(r.seller.state.requests.length, 2);
    assert.equal(r.seller.state.requests[0].hasPayment, false);
    assert.equal(r.seller.state.requests[1].hasPayment, true);
    assert.equal(globalThis.__signCalls.length, 1);
    assert.equal(r.fac.state.settles, 1);
    const tx = globalThis.__signCalls[0];
    assert.equal(tx.chainId, 24101);
    assert.equal(tx.type, 'eip1559');
    assert.equal(tx.to.toLowerCase(), USDC.toLowerCase());
    assert.equal(tx.value, 0n);
    assert.equal(tx.gas, 120000n);
    assert.equal(tx.nonce, 7);
    assert.equal(tx.data, '0xa9059cbb' + PAYTO.slice(2).toLowerCase().padStart(64, '0') + (10000).toString(16).padStart(64, '0'));
    assert.equal(tx.accessList.length, 1);
    assert.equal(tx.accessList[0].storageKeys.length, 0);
    const marker = tx.accessList[0].address.toLowerCase();
    assert.ok(marker.startsWith('0x78343032'), 'x402 marker');
    assert.ok(marker.endsWith('0000000000000000'), '8 zero bytes');
    const validUntil = Number(BigInt('0x' + marker.slice(10, 26)));
    const now = Math.floor(Date.now() / 1000);
    assert.ok(validUntil > now && validUntil <= now + 120 + 5);
    const pay = r.seller.state.payments[0];
    assert.equal(pay.x402Version, 2);
    assert.deepEqual(pay.accepted, option());
    assert.match(pay.payload.signedTransaction, /^0x02[0-9a-f]+$/);
    assert.ok(r.rpc.state.calls.some((c) => c.method === 'eth_chainId'));
  } finally { await r.close(); }
});

test('seller keeps answering 402 after payment: client never pays twice', async () => {
  const r = await rig([option()], { alwaysRefuse: true });
  try {
    const out = await buy(base(r));
    assert.equal(out.status, 402);
    assert.equal(globalThis.__signCalls.length, 1);
    assert.equal(r.seller.state.requests.length, 2);
  } finally { await r.close(); }
});

test('rpc on the wrong chain id: refuse before signing', async () => {
  const r = await rig([option()]);
  await r.rpc.close();
  const bad = await startRpc({ chainId: 1 });
  try {
    await refuses(buy(base(r, { rpcUrl: bad.url })), 'rpc_chain_mismatch');
    assert.equal(globalThis.__signCalls.length, 0);
  } finally { await bad.close(); await r.fac.close(); await r.seller.close(); }
});
