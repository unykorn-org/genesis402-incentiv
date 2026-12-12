// Review 1211b M-B: the buyer and the vault signer refuse a transaction whose gas limit or fee is above the compiled
// ceilings (a hostile or broken RPC sets eth_gasPrice). Throwaway vault in a temp dir, loopback mocks; no key, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { makeSigner } from '../vault-signer.mjs';
import { buy, checkTxFees, FEE_CEILINGS, transferData, deadlineMarker, USDC, CHAIN_ID } from '../lib.mjs';
import { startSeller, startFacilitator, startRpc, option, PAYTO } from './mock.mjs';

const LIB = process.env.INCENTIV_VAULT_LIB || 'C:/Users/Kevan/GitHub_Audit/UnyKorn-X402-aws/tools/keygen/vault-lib.mjs';
const PASS = 'throwaway-fees-test';
const vault = await import(pathToFileURL(LIB).href);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'incentiv-fees-test-'));
vault.initMaster(dir, PASS);
const made = vault.createWallet('evm', { label: 'throwaway fees test wallet', createdBy: 'test' }, dir);
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const env = { INCENTIV_BUYER_ADDRESS: made.address, INCENTIV_VAULT_LIB: LIB, INCENTIV_VAULT_DIR: dir };
const ask = async () => PASS;
const SIGNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'signer.mjs');
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const C = FEE_CEILINGS;
const pay = (o = {}) => ({ type: 'eip1559', chainId: CHAIN_ID, to: USDC, value: 0n, gas: 120000n, data: transferData(PAYTO, 10000n), nonce: 1,
  maxFeePerGas: 64752000000000n, maxPriorityFeePerGas: 1000000000n, accessList: [{ address: deadlineMarker(1800000000), storageKeys: [] }], ...o });
const baseTx = (o = {}) => ({ type: 'eip1559', chainId: 8453, to: BASE_USDC, value: 0n, gas: 60000n, data: '0x095ea7b3' + '0'.repeat(128), nonce: 1,
  maxFeePerGas: 20000000n, maxPriorityFeePerGas: 1000000n, ...o });
const code = (c) => (e) => { assert.equal(e.code, c, e.message); return true; };

test('M-B compiled ceilings: Incentiv gas = the spec 120000, fees bounded; Base bounded; nothing else listed', () => {
  assert.deepEqual(Object.keys(C).map(Number).sort((a, b) => a - b), [8453, 24101]);
  assert.equal(C[24101].maxGas, 120000n);
  assert.ok(C[24101].maxFeePerGas >= 64752000000000n * 2n, 'room above the live fee the buyer signs today');
  assert.ok(C[24101].maxGas * C[24101].maxFeePerGas <= 10n ** 20n, 'worst-case Incentiv burn at most 100 CENT');
  assert.ok(C[8453].maxGas * C[8453].maxFeePerGas <= 5n * 10n ** 15n, 'worst-case Base burn at most 0.005 ETH');
});

test('M-B checkTxFees: at the ceilings passes; one unit above, missing, legacy or inverted fields refused', () => {
  for (const chain of [24101, 8453]) {
    const mk = chain === 24101 ? pay : baseTx;
    assert.doesNotThrow(() => checkTxFees(mk({ gas: C[chain].maxGas, maxFeePerGas: C[chain].maxFeePerGas, maxPriorityFeePerGas: C[chain].maxFeePerGas })));
    assert.throws(() => checkTxFees(mk({ gas: C[chain].maxGas + 1n })), code('gas_above_ceiling'));
    assert.throws(() => checkTxFees(mk({ maxFeePerGas: C[chain].maxFeePerGas + 1n })), code('fee_above_ceiling'));
    assert.throws(() => checkTxFees(mk({ maxPriorityFeePerGas: C[chain].maxFeePerGas + 1n, maxFeePerGas: C[chain].maxFeePerGas })), code('fee_above_ceiling'));
    assert.throws(() => checkTxFees(mk({ gas: undefined })), code('gas_above_ceiling'));
    assert.throws(() => checkTxFees(mk({ maxFeePerGas: undefined })), code('fee_above_ceiling'));
    assert.throws(() => checkTxFees(mk({ maxFeePerGas: 1000n, maxPriorityFeePerGas: 1001n })), code('fee_above_ceiling'));
    assert.throws(() => checkTxFees(mk({ gasPrice: 1n })), code('fee_above_ceiling'));
    assert.throws(() => checkTxFees(mk({ type: 'legacy' })), code('fee_above_ceiling'));
    assert.throws(() => checkTxFees(mk({ gas: -1n })), code('gas_above_ceiling'));
    assert.throws(() => checkTxFees(mk({ maxFeePerGas: 'lots' })), code('fee_above_ceiling'));
  }
  assert.throws(() => checkTxFees(baseTx({ chainId: 10 })), code('no_fee_ceiling'));
});

test('M-B vault signer refuses the reviewer case (0.01 USDC, maxFeePerGas 1e24, gas 3e7) and Base above its ceiling, even when Base is listed', async () => {
  const s = await makeSigner(env, { ask }, { allowChains: [8453] });
  await assert.rejects(s.signTransaction(pay({ maxFeePerGas: 10n ** 24n, gas: 30000000n })), (e) => ['gas_above_ceiling', 'fee_above_ceiling'].includes(e.code));
  await assert.rejects(s.signTransaction(pay({ maxFeePerGas: 10n ** 24n })), code('fee_above_ceiling'));
  await assert.rejects(s.signTransaction(baseTx({ maxFeePerGas: C[8453].maxFeePerGas + 1n })), code('fee_above_ceiling'));
  await assert.rejects(s.signTransaction(baseTx({ gas: C[8453].maxGas + 1n })), code('gas_above_ceiling'));
  assert.match(await s.signTransaction(pay()), /^0x02[0-9a-f]+$/);
  assert.match(await s.signTransaction(baseTx()), /^0x02[0-9a-f]+$/);
});

test('M-B a listed chain with no compiled ceiling is refused at sign time', async () => {
  const s = await makeSigner(env, { ask }, { allowChains: [10] });
  await assert.rejects(s.signTransaction(baseTx({ chainId: 10 })), code('no_fee_ceiling'));
});

test('M-B buy() refuses before signing when the RPC reports a fee above the ceiling', async () => {
  const fac = await startFacilitator();
  const rpc = await startRpc({ gasPrice: '0x' + (10n ** 24n).toString(16) });
  const seller = await startSeller({ accepts: [option()], facilitatorUrl: fac.url });
  globalThis.__signCalls = []; globalThis.__signerLoads = 0;
  try {
    await assert.rejects(buy({ url: seller.url + '/task', maxUsdc: '0.01', rpcUrl: rpc.url, env: { INCENTIV_BUYER_SIGNER_MODULE: SIGNER }, stateFile: path.join(dir, 'pending.json') }), code('fee_above_ceiling'));   // review 1211d M-3: scratch state, never ~/.unykorn
    assert.equal(globalThis.__signCalls.length, 0, 'nothing was signed');
    assert.equal(seller.state.payments.length, 0, 'nothing was sent');
  } finally { await fac.close(); await rpc.close(); await seller.close(); }
});
