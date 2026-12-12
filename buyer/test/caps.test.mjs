// Review 1211 M-3 / M-4: the pay cap is enforced by the buyer itself (and by the vault signer), flags cannot be doubled,
// and a payment is signed only for the exact offer the operator confirmed. Loopback mocks only; no key, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { buy, BuyerRefusal, parseArgs, HARD_CEILING_ATOMIC, checkPaymentTx, transferData, deadlineMarker, USDC as LIB_USDC, CHAIN_ID } from '../lib.mjs';
import { startSeller, startFacilitator, startRpc, option, PAYTO } from './mock.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SIGNER = path.join(here, 'fixtures', 'signer.mjs');

async function rig(accepts) {
  const fac = await startFacilitator();
  const rpc = await startRpc();
  const seller = await startSeller({ accepts, facilitatorUrl: fac.url });
  globalThis.__signCalls = []; globalThis.__signerLoads = 0; globalThis.__signerOpts = undefined;
  return { fac, rpc, seller, url: seller.url + '/task', close: async () => { await fac.close(); await rpc.close(); await seller.close(); } };
}
const STATE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'incentiv-buyer-state-')), 'pending.json');   // review 1211c I-2: scratch state file
const base = (r, extra = {}) => ({ url: r.url, maxUsdc: '0.01', rpcUrl: r.rpc.url, env: { INCENTIV_BUYER_SIGNER_MODULE: SIGNER }, stateFile: STATE, ...extra });
const refuses = async (p, code) => {
  await assert.rejects(p, (e) => { assert.ok(e instanceof BuyerRefusal, String(e)); assert.equal(e.code, code); return true; });
};
const tx = (o = {}) => ({ type: 'eip1559', chainId: CHAIN_ID, to: LIB_USDC, value: 0n, gas: 120000n, data: transferData(PAYTO, o.amount ?? 10000n), nonce: 1,
  maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, accessList: [{ address: deadlineMarker(1800000000), storageKeys: [] }], ...o.over });

test('M-3 the compiled ceiling is 0.01 USDC (10000 atomic)', () => {
  assert.equal(HARD_CEILING_ATOMIC, 10000n);
});

test('M-3 parseArgs rejects a repeated flag (no "last one wins" cap raise)', () => {
  assert.throws(() => parseArgs(['http://x', '--max-usdc', '0.01', '--max-usdc', '5']), /duplicate/i);
  assert.throws(() => parseArgs(['http://x', '--dry-run', '--dry-run']), /duplicate/i);
  assert.throws(() => parseArgs(['http://x', '--max-usdc']), /value/i);
  assert.throws(() => parseArgs(['http://x', '--max-usdc', '--dry-run']), /value/i);
});

test('M-3 buy refuses a --max-usdc above the compiled ceiling before any request', async () => {
  const r = await rig([option()]);
  try {
    await refuses(buy(base(r, { maxUsdc: '0.02' })), 'max_above_ceiling');
    assert.equal(r.seller.state.requests.length, 0);
    assert.equal(globalThis.__signerLoads, 0);
  } finally { await r.close(); }
});

test('M-3 buy hands its cap to the signer module (getSigner({ maxUsdcAtomic }))', async () => {
  const r = await rig([option()]);
  try {
    const out = await buy(base(r, { maxUsdc: '0.01' }));
    assert.equal(out.status, 200);
    assert.deepEqual(globalThis.__signerOpts, { maxUsdcAtomic: 10000n });
  } finally { await r.close(); }
});

test('M-3 checkPaymentTx: only a plain Incentiv USDC transfer at or under the cap passes', () => {
  assert.doesNotThrow(() => checkPaymentTx(tx(), 10000n));
  assert.throws(() => checkPaymentTx(tx({ amount: 10001n }), 10000n), (e) => e.code === 'amount_above_cap');
  assert.throws(() => checkPaymentTx(tx(), 20000n), (e) => e.code === 'max_above_ceiling');
  assert.throws(() => checkPaymentTx(tx({ over: { chainId: 8453 } }), 10000n), (e) => e.code === 'not_a_payment_tx');
  assert.throws(() => checkPaymentTx(tx({ over: { to: '0x3333333333333333333333333333333333333333' } }), 10000n), (e) => e.code === 'not_a_payment_tx');
  assert.throws(() => checkPaymentTx(tx({ over: { value: 1n } }), 10000n), (e) => e.code === 'not_a_payment_tx');
  assert.throws(() => checkPaymentTx(tx({ over: { data: '0x095ea7b3' + PAYTO.slice(2).padStart(64, '0') + '1'.padStart(64, '0') } }), 10000n), (e) => e.code === 'not_a_payment_tx');
  assert.throws(() => checkPaymentTx(tx({ over: { data: transferData(PAYTO, 1n) + '00' } }), 10000n), (e) => e.code === 'not_a_payment_tx');
});

test('M-4 buy signs only the offer the operator confirmed: a changed payTo / amount / asset / network aborts before signing', async () => {
  for (const [field, value] of [['payTo', '0x3333333333333333333333333333333333333333'], ['amount', '9000'], ['asset', '0x4444444444444444444444444444444444444444'], ['network', 'eip155:1']]) {
    const accepts = [option()];
    const r = await rig(accepts);
    try {
      const planned = await buy(base(r, { dryRun: true, env: {} }));
      const expect = { payTo: planned.plan.payTo, amount: planned.plan.amountAtomic, asset: planned.plan.asset, network: planned.plan.network, scheme: planned.plan.scheme };
      accepts[0] = option({ [field]: value });
      if (field === 'network' || field === 'asset') accepts.push(option({ [field]: value, payTo: PAYTO }));
      await assert.rejects(buy(base(r, { expect })), (e) => e instanceof BuyerRefusal && ['offer_changed', 'no_incentiv_option', 'asset_mismatch'].includes(e.code), field);
      assert.equal(globalThis.__signCalls.length, 0, field + ': nothing signed');
    } finally { await r.close(); }
  }
});

test('M-4 buy with an unchanged offer and expect set: pays once', async () => {
  const r = await rig([option()]);
  try {
    const planned = await buy(base(r, { dryRun: true, env: {} }));
    assert.equal(planned.plan.asset.toLowerCase(), LIB_USDC.toLowerCase());
    const out = await buy(base(r, { expect: { payTo: planned.plan.payTo, amount: planned.plan.amountAtomic, asset: planned.plan.asset, network: planned.plan.network, scheme: planned.plan.scheme } }));
    assert.equal(out.status, 200); assert.equal(globalThis.__signCalls.length, 1);
  } finally { await r.close(); }
});

test('M-4 an expect with a missing field is refused (no partial pinning)', async () => {
  const r = await rig([option()]);
  try {
    await refuses(buy(base(r, { expect: { payTo: PAYTO, amount: '10000' } })), 'bad_expect');
    assert.equal(r.seller.state.requests.length, 0);
  } finally { await r.close(); }
});
