// Unit tests for vault-signer.mjs. Uses the REAL vault-lib against a throwaway vault in a temp dir, holding a throwaway key
// generated inside this test. No real key, no real vault, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeSigner, getSigner } from '../vault-signer.mjs';
import { deadlineMarker, transferData, USDC, CHAIN_ID } from '../lib.mjs';

const LIB = process.env.INCENTIV_VAULT_LIB || 'C:/Users/Kevan/GitHub_Audit/UnyKorn-X402-aws/tools/keygen/vault-lib.mjs';
const PASS = 'throwaway-test-passphrase-1';   // test-only; protects only the throwaway vault below
const vault = await import(pathToFileURL(LIB).href);
const viemUrl = pathToFileURL(path.join(path.dirname(LIB), '..', '..', 'node_modules', 'viem', '_esm', 'index.js')).href;
const viem = await import(viemUrl);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'incentiv-signer-test-'));
vault.initMaster(dir, PASS);
const made = vault.createWallet('evm', { label: 'throwaway test wallet', createdBy: 'test' }, dir);   // generates a fresh key; returns public facts only
const ADDRESS = made.address;
const env = (extra = {}) => ({ INCENTIV_BUYER_ADDRESS: ADDRESS, INCENTIV_VAULT_LIB: LIB, INCENTIV_VAULT_DIR: dir, ...extra });
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const payTo = '0xFCc1D28Ad797d65CDDb2A7219c5BE6B062653cb3';
const tx = () => ({
  type: 'eip1559', chainId: CHAIN_ID, to: USDC, value: 0n, gas: 120000n, data: transferData(payTo, 10000n),
  nonce: 3, maxFeePerGas: 64752000000000n, maxPriorityFeePerGas: 1000000000n,
  accessList: [{ address: deadlineMarker(1800000000), storageKeys: [] }]
});

test('signs an eip1559 tx on chain 24101 and the signature recovers to the vault wallet', async () => {
  const asked = [];
  const s = await makeSigner(env(), { ask: async (q) => { asked.push(q); return PASS; } });
  assert.equal(s.address.toLowerCase(), ADDRESS.toLowerCase());
  assert.deepEqual(Object.keys(s).sort(), ['address', 'signTransaction']);   // nothing key-shaped is exposed
  assert.equal(asked.length, 1);
  const raw = await s.signTransaction(tx());
  assert.match(raw, /^0x02[0-9a-f]+$/);
  const parsed = viem.parseTransaction(raw);
  assert.equal(parsed.chainId, 24101);
  assert.equal(parsed.to.toLowerCase(), USDC.toLowerCase());
  assert.equal(parsed.data, transferData(payTo, 10000n));
  assert.equal(parsed.accessList[0].address.toLowerCase(), deadlineMarker(1800000000).toLowerCase());
  const signer = await viem.recoverTransactionAddress({ serializedTransaction: raw });
  assert.equal(signer.toLowerCase(), ADDRESS.toLowerCase());
});

test('wrong passphrase: refuses, no signer, message carries neither passphrase nor key', async () => {
  const bad = 'not-the-right-passphrase';
  await assert.rejects(makeSigner(env(), { ask: async () => bad }), (e) => {
    assert.match(e.message, /did not open/);
    assert.ok(!e.message.includes(bad));
    assert.ok(!/0x[0-9a-fA-F]{64}/.test(e.message));
    return true;
  });
});

test('empty passphrase: refuses', async () => {
  await assert.rejects(makeSigner(env(), { ask: async () => '' }), /no passphrase/);
});

test('address not in the vault: refuses before any prompt', async () => {
  let prompted = false;
  const other = '0x2222222222222222222222222222222222222222';
  await assert.rejects(makeSigner(env({ INCENTIV_BUYER_ADDRESS: other }), { ask: async () => { prompted = true; return PASS; } }), /no active vault wallet/);
  assert.equal(prompted, false);
});

test('bad or missing INCENTIV_BUYER_ADDRESS: refuses before any prompt', async () => {
  let prompted = false;
  const ask = async () => { prompted = true; return PASS; };
  await assert.rejects(makeSigner(env({ INCENTIV_BUYER_ADDRESS: 'nope' }), { ask }), /INCENTIV_BUYER_ADDRESS/);
  await assert.rejects(makeSigner(env({ INCENTIV_BUYER_ADDRESS: '' }), { ask }), /INCENTIV_BUYER_ADDRESS/);
  assert.equal(prompted, false);
});

test('a retired wallet is not offered for signing', async () => {
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'incentiv-signer-test-'));
  try {
    vault.initMaster(d2, PASS);
    const w = vault.createWallet('evm', { label: 'to retire', createdBy: 'test' }, d2);
    vault.retireWallet(path.basename(w.file), w.address, 'test', d2);
    await assert.rejects(makeSigner(env({ INCENTIV_BUYER_ADDRESS: w.address, INCENTIV_VAULT_DIR: d2 }), { ask: async () => PASS }), /no active vault wallet/);
  } finally { fs.rmSync(d2, { recursive: true, force: true }); }
});

test('no TTY and no injected prompt: refuses (no env or argv passphrase fallback)', async () => {
  const was = process.stdin.isTTY;
  Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
  try {
    await assert.rejects(getSigner.call(null), /INCENTIV_BUYER_ADDRESS|interactive terminal/);   // env of this process has no address, so it stops first; the next case reaches the prompt
    const saved = { ...process.env };
    Object.assign(process.env, env({ INCENTIV_VAULT_PASSPHRASE: PASS }));
    try { await assert.rejects(getSigner(), /interactive terminal/); } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
  } finally { Object.defineProperty(process.stdin, 'isTTY', { value: was, configurable: true }); }
});

test('source never writes, logs or exports key material', () => {
  const src = fs.readFileSync(new URL('../vault-signer.mjs', import.meta.url), 'utf8');
  assert.ok(!/console\.(log|error|warn|info)/.test(src));
  assert.ok(!/writeFile|appendFile/.test(src));
  assert.ok(!/export\s+(const|let|var)\s+\w*(secret|key)/i.test(src));
});

// ---- review 1211 M-3: the vault signer enforces the pay cap itself ----
const ask = async () => PASS;
test('M-3 default policy: signs an Incentiv USDC transfer at the 0.01 USDC default cap, refuses one unit more', async () => {
  const s = await makeSigner(env(), { ask });
  assert.match(await s.signTransaction(tx()), /^0x02[0-9a-f]+$/);
  await assert.rejects(s.signTransaction({ ...tx(), data: transferData(payTo, 10001n) }), (e) => e.code === 'amount_above_cap');
});
test('M-3 a caller cap below the default is enforced; a cap above the compiled ceiling is refused before the prompt', async () => {
  const s = await makeSigner(env(), { ask }, { maxUsdcAtomic: 5000n });
  await assert.rejects(s.signTransaction(tx()), (e) => e.code === 'amount_above_cap');
  let prompted = 0;
  await assert.rejects(makeSigner(env(), { ask: async () => { prompted++; return PASS; } }, { maxUsdcAtomic: 10001n }), (e) => e.code === 'max_above_ceiling');
  assert.equal(prompted, 0);
});
test('M-3 refuses anything that is not a plain Incentiv USDC transfer (approve, other token, native value, other chain)', async () => {
  const s = await makeSigner(env(), { ask });
  for (const bad of [
    { ...tx(), data: '0x095ea7b3' + payTo.slice(2).toLowerCase().padStart(64, '0') + 'f'.repeat(64) },
    { ...tx(), to: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
    { ...tx(), value: 1n },
    { ...tx(), chainId: 8453 }
  ]) await assert.rejects(s.signTransaction(bad), (e) => e.code === 'not_a_payment_tx' || e.code === 'chain_not_allowed');
});
test('M-3 another chain is signed only when the caller lists it (the round trip lists Base for approve + bridge)', async () => {
  const s = await makeSigner(env(), { ask }, { allowChains: [8453] });
  // review 1211b M-B (protocol change): a Base tx must also sit under Base's compiled fee ceiling (5 gwei), so it carries Base-sized fees
  assert.match(await s.signTransaction({ ...tx(), chainId: 8453, to: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', maxFeePerGas: 20000000n, maxPriorityFeePerGas: 1000000n }), /^0x02[0-9a-f]+$/);
  await assert.rejects(s.signTransaction({ ...tx(), chainId: 1 }), (e) => e.code === 'chain_not_allowed');
  await assert.rejects(s.signTransaction({ ...tx(), data: transferData(payTo, 10001n) }), (e) => e.code === 'amount_above_cap');
});
