// Vault-backed signer module for packages/incentiv-buyer.
// Contract (lib.mjs loadSigner): export async getSigner() -> { address, signTransaction(tx) -> '0x02...' (EIP-1559 raw signed tx) }.
//
//   INCENTIV_BUYER_SIGNER_MODULE=./vault-signer.mjs
//   INCENTIV_BUYER_ADDRESS=0x7d9a65d06dcc435a52D5880C6310Bd6E96c156DB      # public address, picks the sealed wallet
//   INCENTIV_VAULT_LIB=<abs path to tools/keygen/vault-lib.mjs>              # default below
//   INCENTIV_VAULT_DIR=<vault dir>                                           # default: vault-lib defaultDir()
//
// Rules (CLAUDE.md "Wallet signing"): the vault signs, the key never leaves this process, nothing is written to disk, env or log.
// The ONLY thing the owner types is the vault passphrase at a hidden prompt (TTY required; no env or argv fallback).
// Unlock flow is the one in unykorn-control/scripts/send-from-vault.mjs: list() to find the wallet (addresses and labels only),
// hidden prompt, openWallet(file, pass), confirm the opened key derives the expected address, then drop the passphrase.
// Tests: test/vault-signer.test.mjs runs the real vault-lib against a throwaway vault in a temp dir with a throwaway key.
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
import { checkPaymentTx, checkTxFees, HARD_CEILING_ATOMIC, CHAIN_ID, BuyerRefusal } from './lib.mjs';

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const KEY = /^0x[0-9a-fA-F]{64}$/;
const DEFAULT_LIB = 'C:/Users/Kevan/GitHub_Audit/UnyKorn-X402-aws/tools/keygen/vault-lib.mjs';

// Same masking approach as send-from-vault.mjs: the question is echoed, typed characters are shown as '*'.
export function askHidden(question) {
  if (!process.stdin.isTTY) return Promise.reject(new Error('vault passphrase needs an interactive terminal (no env or argv fallback by design)'));
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    rl._writeToOutput = (s) => {
      if (s.includes(question)) process.stderr.write(question);
      else if (s && !s.startsWith('\x1b')) process.stderr.write('*'.repeat(s.replace(/[\r\n]/g, '').length));
    };
    rl.question(question, (answer) => { rl.close(); process.stderr.write('\n'); resolve(answer.trim()); });
  });
}

// viem is not a dependency of this package. Use it from here if present, else from the install next to the vault lib.
async function loadViemAccounts(libPath) {
  try { return await import('viem/accounts'); } catch { /* fall through */ }
  const resolved = createRequire(path.resolve(libPath)).resolve('viem/accounts');
  return import(pathToFileURL(resolved).href);
}

/**
 * Build a signer. `deps.ask` and `deps.viemAccounts` exist so tests can run without a TTY; production uses the defaults.
 * Nothing but { address, signTransaction } is returned: the key stays inside the closure.
 * policy (review 1211 M-3), enforced on every signature:
 *   maxUsdcAtomic  cap for an Incentiv payment (default and ceiling: lib.mjs HARD_CEILING_ATOMIC, 0.01 USDC). On chain 24101
 *                  only a plain USDC transfer at or under the cap is signed.
 *   allowChains    other chain ids the caller signs for itself (the round trip lists Base 8453 for approve + bridge, which
 *                  it caps and confirms before calling). Any other chain is refused.
 *   Every chain: gas limit and fees at or under lib.mjs FEE_CEILINGS (review 1211b M-B); a chain without one is refused.
 */
export async function makeSigner(env = process.env, deps = {}, policy = {}) {
  const cap = policy.maxUsdcAtomic === undefined || policy.maxUsdcAtomic === null ? HARD_CEILING_ATOMIC : BigInt(policy.maxUsdcAtomic);
  if (cap <= 0n || cap > HARD_CEILING_ATOMIC) throw new BuyerRefusal('max_above_ceiling', `signer cap ${cap} atomic is outside (0, ${HARD_CEILING_ATOMIC}]`);
  const allowChains = new Set((policy.allowChains || []).map(Number).filter((c) => c !== CHAIN_ID));
  const want = String(env.INCENTIV_BUYER_ADDRESS || '');
  if (!ADDR.test(want)) throw new Error('INCENTIV_BUYER_ADDRESS must be the 0x public address of a sealed vault wallet');
  const libPath = env.INCENTIV_VAULT_LIB || DEFAULT_LIB;
  const vault = await import(pathToFileURL(path.resolve(libPath)).href);
  const dir = env.INCENTIV_VAULT_DIR || vault.defaultDir();
  const entry = vault.list(dir).find((w) => w.chain === 'evm' && w.status === 'active' && String(w.address).toLowerCase() === want.toLowerCase());
  if (!entry) throw new Error('no active vault wallet with that address; nothing was signed');
  const { privateKeyToAccount } = deps.viemAccounts || await loadViemAccounts(libPath);
  let pass = await (deps.ask || askHidden)('Vault passphrase (hidden): ');
  if (!pass) throw new Error('no passphrase typed; nothing was signed');
  let account;
  try {
    const opened = vault.openWallet(entry.file, pass, dir);
    if (!KEY.test(String(opened.secret))) throw new Error('vault returned a secret that is not a 32-byte hex key');
    account = privateKeyToAccount(opened.secret);   // opened.secret goes nowhere else: not returned, logged or stored
  } catch (e) {
    // Never include the passphrase or any secret in the message.
    throw new Error('the vault did not open (wrong passphrase?)');
  } finally { pass = null; }
  if (account.address.toLowerCase() !== want.toLowerCase()) throw new Error('unsealed key does not match the requested address; refusing');
  return {
    address: account.address,
    async signTransaction(tx) {   // viem: type eip1559, as built by lib.mjs
      const chain = Number(tx && tx.chainId);
      if (chain === CHAIN_ID) checkPaymentTx(tx, cap);
      else if (!allowChains.has(chain)) throw new BuyerRefusal('chain_not_allowed', `refusing to sign for chain ${chain}`);
      checkTxFees(tx);   // review 1211b M-B: gas and fees bounded by lib.mjs FEE_CEILINGS on every chain, whatever the RPC said
      return account.signTransaction(tx);
    }
  };
}

/** Signer-module entry for lib.mjs: buy() passes { maxUsdcAtomic }; the env can never raise it. */
export async function getSigner(opts) { return makeSigner(process.env, {}, { maxUsdcAtomic: opts && opts.maxUsdcAtomic }); }
