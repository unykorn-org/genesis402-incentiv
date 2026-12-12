// Incentiv x402 buyer (scheme incentiv-eoa-tx, eip155:24101). Zero dependencies.
// Facts and sources: docs/incentiv/GROUND-TRUTH.md and docs/incentiv/BUY-SIDE-AND-AGENTS.md.
// The signing key never enters this package: a signer is injected from a module path in
// INCENTIV_BUYER_SIGNER_MODULE (see README in the doc). No env key, file key or argument key exists.
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const NETWORK = 'eip155:24101';
export const CHAIN_ID = 24101;
export const SCHEME = 'incentiv-eoa-tx';
export const USDC = '0x16e43840d8D79896A389a3De85aB0B0210C05685'; // confirmed contract on 24101
export const DEFAULT_RPC = 'https://rpc.incentiv.io';
const GAS_LIMIT = 120000n; // spec cap for the eoa payment tx
const ADDR = /^0x[0-9a-fA-F]{40}$/;
// Review 1211 M-3: the most this buyer will ever sign for one payment, whatever a flag, env or caller says. Raising it is a
// code change to this constant (reviewed), never a runtime option.
export const HARD_CEILING_ATOMIC = 10000n;   // 0.01 USDC
export const DEFAULT_MAX_USDC = '0.01';

export class BuyerRefusal extends Error {
  constructor(code, message) { super(message || code); this.name = 'BuyerRefusal'; this.code = code; }
}

export function parseUsdc(s) {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(s).trim());
  if (!m) throw new BuyerRefusal('bad_amount', `Not a USDC amount with at most 6 decimals: ${s}`);
  return BigInt(m[1]) * 1000000n + BigInt((m[2] || '').padEnd(6, '0') || '0');
}

export function parseArgs(argv) {
  const out = { url: null, maxUsdc: DEFAULT_MAX_USDC, dryRun: false, method: 'GET', data: null, abandon: false };
  const seen = new Set();
  // Review 1211 M-3: a flag given twice is refused (no "last one wins" way to raise the cap); a value flag needs a value.
  const value = (i, a) => { const v = argv[i]; if (v === undefined || String(v).startsWith('--')) throw new Error(`option ${a} needs a value`); return v; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { if (seen.has(a)) throw new Error(`duplicate option: ${a}`); seen.add(a); }
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--max-usdc') out.maxUsdc = value(++i, a);
    else if (a === '--method') out.method = String(value(++i, a)).toUpperCase();
    else if (a === '--data') out.data = value(++i, a);
    else if (a === '--abandon') { if (out.url) throw new Error(`unexpected argument: ${out.url}`); out.abandon = true; out.url = value(++i, a); }
    else if (a.startsWith('--')) throw new Error(`unknown option: ${a}`);
    else if (!out.url) out.url = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!out.url) throw new Error('usage: buy.mjs <url> [--max-usdc 0.01] [--dry-run] [--method M] [--data JSON]\n       buy.mjs --abandon <url> [--method M] [--data JSON]');
  if (out.abandon && (out.dryRun || seen.has('--max-usdc'))) throw new Error('--abandon takes only --method and --data');
  return out;
}

function assertSafeUrl(u, what) {
  let x; try { x = new URL(u); } catch { throw new BuyerRefusal('bad_url', `${what} is not a URL`); }
  const local = x.hostname === 'localhost' || x.hostname === '127.0.0.1' || x.hostname === '[::1]';
  if (x.protocol !== 'https:' && !(x.protocol === 'http:' && local)) throw new BuyerRefusal('bad_url', `${what} must be https (http only for localhost)`);
  return x;
}

async function readChallenge(res) {
  let body = null;
  try { body = await res.clone().json(); } catch { /* fall through to header */ }
  if (!body || !Array.isArray(body.accepts)) {
    const h = res.headers.get('payment-required');
    if (h) { try { body = JSON.parse(Buffer.from(h, 'base64').toString('utf8')); } catch { body = null; } }
  }
  if (!body || !Array.isArray(body.accepts)) throw new BuyerRefusal('bad_challenge', 'The 402 carried no readable accepts[].');
  return body;
}

export function selectOffer(challenge, maxAtomic) {
  const cands = challenge.accepts.filter((o) => o && o.network === NETWORK && o.scheme === SCHEME);
  if (!cands.length) throw new BuyerRefusal('no_incentiv_option', `No ${SCHEME} option on ${NETWORK} in the 402.`);
  const o = cands[0];
  if (String(o.asset).toLowerCase() !== USDC.toLowerCase()) throw new BuyerRefusal('asset_mismatch', `Asset ${o.asset} is not the confirmed USDC ${USDC}.`);
  if (!ADDR.test(String(o.payTo))) throw new BuyerRefusal('bad_payto', 'payTo is not an address.');
  if (!/^[1-9]\d*$/.test(String(o.amount))) throw new BuyerRefusal('bad_amount', 'amount is not a positive integer string.');
  if (BigInt(o.amount) > maxAtomic) throw new BuyerRefusal('price_exceeds_max', `Price ${o.amount} atomic exceeds max ${maxAtomic}.`);
  const t = o.maxTimeoutSeconds;
  if (!Number.isInteger(t) || t < 1) throw new BuyerRefusal('bad_timeout', 'maxTimeoutSeconds must be a positive integer.');
  return o;
}

/**
 * Review 1211 M-3: the last check before any signature. The tx must be a plain USDC transfer on Incentiv (chain 24101,
 * to the confirmed USDC, no native value, transfer(address,uint256) and nothing else) moving at most capAtomic, and the
 * cap itself may not exceed HARD_CEILING_ATOMIC. Throws BuyerRefusal otherwise. Used by buy() and by vault-signer.mjs.
 */
export function checkPaymentTx(tx, capAtomic) {
  const cap = BigInt(capAtomic);
  if (cap <= 0n || cap > HARD_CEILING_ATOMIC) throw new BuyerRefusal('max_above_ceiling', `Cap ${cap} atomic is outside (0, ${HARD_CEILING_ATOMIC}] (the compiled ceiling).`);
  const t = tx || {};
  const data = String(t.data || '').toLowerCase();
  if (Number(t.chainId) !== CHAIN_ID || String(t.to || '').toLowerCase() !== USDC.toLowerCase() || BigInt(t.value || 0n) !== 0n
    || !/^0xa9059cbb[0-9a-f]{128}$/.test(data)) throw new BuyerRefusal('not_a_payment_tx', 'Refusing to sign: not a plain USDC transfer on Incentiv.');
  const amount = BigInt('0x' + data.slice(74));
  if (amount > cap) throw new BuyerRefusal('amount_above_cap', `Refusing to sign: transfer of ${amount} atomic is above the cap ${cap}.`);
  return amount;
}

// Review 1211b M-B: the most gas and fee any transaction may authorise, per chain, whatever an RPC answers. Compiled
// constants (raising one is a reviewed code change, never a runtime option). A chain not listed here is never signed.
//   24101 Incentiv: the payment tx only. Gas = the spec cap (SPEC 3.3 item 3, 120000). Fee: 200,000 gwei, about 3x the
//         buyer's own 2 x eth_gasPrice from the live read noted in buy() (32,376 gwei on 2026-12-11). Worst case 24 CENT.
//   8453  Base: USDC approve + Hyperlane transferRemote in scripts/incentiv-roundtrip.mjs (gas = estimate + 25%).
//         Gas 500,000; fee 5 gwei. Worst case 0.0025 ETH (the bridge's ETH value is capped separately there).
export const FEE_CEILINGS = Object.freeze({
  24101: Object.freeze({ maxGas: 120000n, maxFeePerGas: 200000000000000n }),
  8453: Object.freeze({ maxGas: 500000n, maxFeePerGas: 5000000000n })
});
const bigOrNull = (v) => { if (v === undefined || v === null || v === '') return null; try { return BigInt(v); } catch { return null; } };
/**
 * Review 1211b M-B: refuses (BuyerRefusal) a tx whose gas limit or fees are missing, malformed or above FEE_CEILINGS for
 * its chain, a non-EIP-1559 tx, a priority fee above the max fee, and any chain without a compiled ceiling.
 */
export function checkTxFees(tx) {
  const t = tx || {};
  const chain = Number(t.chainId);
  const c = Object.prototype.hasOwnProperty.call(FEE_CEILINGS, chain) ? FEE_CEILINGS[chain] : null;
  if (!c) throw new BuyerRefusal('no_fee_ceiling', `Refusing to sign: no compiled gas/fee ceiling for chain ${t.chainId}.`);
  if (t.type !== 'eip1559' || t.gasPrice !== undefined) throw new BuyerRefusal('fee_above_ceiling', 'Refusing to sign: only an EIP-1559 tx with maxFeePerGas / maxPriorityFeePerGas is signed.');
  const gas = bigOrNull(t.gas);
  if (gas === null || gas <= 0n || gas > c.maxGas) throw new BuyerRefusal('gas_above_ceiling', `Refusing to sign: gas limit ${t.gas} is outside (0, ${c.maxGas}] for chain ${chain}.`);
  const maxFee = bigOrNull(t.maxFeePerGas), tip = bigOrNull(t.maxPriorityFeePerGas);
  if (maxFee === null || maxFee < 0n || maxFee > c.maxFeePerGas) throw new BuyerRefusal('fee_above_ceiling', `Refusing to sign: maxFeePerGas ${t.maxFeePerGas} is outside [0, ${c.maxFeePerGas}] wei for chain ${chain}.`);
  if (tip === null || tip < 0n || tip > maxFee) throw new BuyerRefusal('fee_above_ceiling', `Refusing to sign: maxPriorityFeePerGas ${t.maxPriorityFeePerGas} is outside [0, maxFeePerGas].`);
  return { gas, maxFee };
}

export function transferData(payTo, amount) {
  return '0xa9059cbb' + payTo.slice(2).toLowerCase().padStart(64, '0') + BigInt(amount).toString(16).padStart(64, '0');
}

export function deadlineMarker(validUntil) {
  // address bytes: "x402" (78343032) + validUntil uint64 big-endian + 8 zero bytes (SPEC 3.3)
  return '0x78343032' + BigInt(validUntil).toString(16).padStart(16, '0') + '0000000000000000';
}

function plan(o, validUntil) {
  return {
    scheme: SCHEME, network: NETWORK, header: 'PAYMENT-SIGNATURE',
    payTo: o.payTo, asset: o.asset, amountAtomic: String(o.amount), amountUsdc: (Number(o.amount) / 1e6).toFixed(6),
    validUntil,
    tx: {
      type: 'eip1559', chainId: CHAIN_ID, to: USDC, value: '0', gas: Number(GAS_LIMIT),
      data: transferData(o.payTo, o.amount),
      accessList: [{ address: deadlineMarker(validUntil), storageKeys: [] }],
      nonce: 'read from rpc (latest) at sign time', fees: 'read from rpc eth_gasPrice at sign time'
    }
  };
}

async function loadSigner(env, opts) {
  const p = env && env.INCENTIV_BUYER_SIGNER_MODULE;
  if (!p) throw new BuyerRefusal('signer_module_required', 'Set INCENTIV_BUYER_SIGNER_MODULE to a module exporting getSigner(). No key is read from env, files or arguments.');
  let mod;
  try { mod = await import(pathToFileURL(path.resolve(p)).href); } catch (e) { throw new BuyerRefusal('signer_module_invalid', `Cannot load signer module: ${e.message}`); }
  if (typeof mod.getSigner !== 'function') throw new BuyerRefusal('signer_module_invalid', 'Signer module has no getSigner().');
  const s = await mod.getSigner(opts);   // the signer may enforce the same cap itself (vault-signer.mjs does)
  if (!s || !ADDR.test(String(s.address)) || typeof s.signTransaction !== 'function') throw new BuyerRefusal('signer_module_invalid', 'getSigner() must return { address, signTransaction(tx) }.');
  return s;
}

async function rpc(url, method, params) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error || j.result == null) throw new BuyerRefusal('rpc_error', `rpc ${method} failed`);
  return j.result;
}

async function readResponse(res) {
  const text = await res.text();
  let body = text; try { body = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, body, paymentResponse: res.headers.get('payment-response'), retryAfter: res.headers.get('retry-after') };
}

// ---------------- pending-purchase state (review 1211c I-2) ----------------
// A paid answer that is not a clean result (no 2xx, and not charged:false) leaves the purchase PENDING: the signed payment
// may be on chain. The buyer then never signs a second payment for that purchase. It keeps, per route, the signed payment
// header, the rail's settle ticket (when one was given), the tx hash and the route in a local state file (mode 600), and
// every later run re-sends that SAME payment with X-SETTLE-TICKET instead of paying again. The entry is removed only by a
// 2xx answer, or (review 1211d I-1) a charged:false answer to the very FIRST send of a payment (no ticket held, not a
// resume) that is not retryable. A re-send (ticket held, or a resume run) never clears on charged:false: the rail answers
// charged:false for refusals made before it reads the payment at all (503 ledger_unavailable, 429 rate_limited), which say
// nothing about a payment that may already be on chain. abandon() (buy.mjs --abandon) is the only other way to clear one.
// The ticket is a bearer secret: this module never logs it.
//   path: buy({ stateFile }) > env.INCENTIV_BUYER_STATE_FILE > env.INCENTIV_BUYER_STATE > process.env.INCENTIV_BUYER_STATE_FILE
//         > ~/.unykorn/incentiv-buyer/pending.json   (review 1211d M-3: tests set INCENTIV_BUYER_STATE_FILE to a scratch file)
// Review 1211d M-1: every read-decide-write of the state file runs under an exclusive lock file (<state>.lock, O_EXCL).
// A run waits up to lockWaitMs for it, then refuses (state_locked) without fetching or signing. A lock left by a crashed
// run is never broken automatically: remove it by hand once no buyer run is active (docs/incentiv/TURN-ON.md).
const TICKET_RE = /^[0-9a-f]{32}$/;
export const DEFAULT_RESENDS = 3;      // in-run re-sends after an uncertain answer that carries Retry-After
export const DEFAULT_MAX_WAIT_S = 60;  // longest Retry-After honoured inside one run; longer => left for a resume run
export const DEFAULT_LOCK_WAIT_MS = 30000;   // longest wait for another run's state lock before refusing
export function stateFileOf(env, stateFile) {
  return stateFile || (env && (env.INCENTIV_BUYER_STATE_FILE || env.INCENTIV_BUYER_STATE)) || process.env.INCENTIV_BUYER_STATE_FILE
    || path.join(os.homedir(), '.unykorn', 'incentiv-buyer', 'pending.json');
}
/** Review 1211d M-1: takes <file>.lock with O_EXCL; returns its release function. Fails closed (state_locked) after waitMs. */
export async function lockState(file, waitMs = DEFAULT_LOCK_WAIT_MS) {
  const lock = file + '.lock';
  try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); }
  catch (e) { throw new BuyerRefusal('state_unwritable', `Cannot create the state directory for ${file} (${e && e.code}). Nothing was sent.`); }
  const until = Date.now() + Math.max(0, Number(waitMs) || 0);
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      fs.closeSync(fd);
      let done = false;
      return () => { if (done) return; done = true; try { fs.unlinkSync(lock); } catch { /* already gone */ } };
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } try { fs.unlinkSync(lock); } catch { /* ignore */ } }
      if (!e || e.code !== 'EEXIST') throw new BuyerRefusal('state_unwritable', `Cannot take the state lock ${lock} (${e && e.code}). Nothing was sent.`);
      if (Date.now() >= until) throw new BuyerRefusal('state_locked', `Another buyer run holds ${lock}. Nothing was sent or signed. If no buyer run is active (a crashed run left it), check the pending purchase, then delete that lock file by hand.`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}
async function withLock(file, waitMs, fn) { const release = await lockState(file, waitMs); try { return await fn(); } finally { release(); } }
export function routeKey(method, url, data) {
  return crypto.createHash('sha256').update(String(method || 'GET').toUpperCase() + ' ' + String(url) + ' ' + String(data || '')).digest('hex');
}
export function readState(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    throw new BuyerRefusal('state_unreadable', `The pending-purchase state file cannot be read (${e && e.code}); refusing to pay, it may hold a purchase already paid.`);
  }
  let j; try { j = JSON.parse(raw); } catch { j = null; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new BuyerRefusal('state_unreadable', 'The pending-purchase state file is not valid; refusing to pay, it may hold a purchase already paid.');
  return j;
}
function writeState(file, db) {
  if (!Object.keys(db).length) { try { fs.unlinkSync(file); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; } return; }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* best effort on filesystems without modes */ }
  fs.renameSync(tmp, file);
}
function putPending(file, key, rec) { const db = readState(file); db[key] = Object.assign({}, db[key] || {}, rec, { updated_at: new Date().toISOString() }); writeState(file, db); }
function dropPending(file, key) { const db = readState(file); if (key in db) { delete db[key]; writeState(file, db); } }
/** The pending purchase for a route, WITHOUT its ticket (safe to print), or null. */
export function pendingFor({ url, method = 'GET', data = null, env = {}, stateFile = null }) {
  const rec = readState(stateFileOf(env, stateFile))[routeKey(method, url, data)];
  return rec ? { route: rec.route, tx_hash: rec.tx_hash || null, has_ticket: !!rec.ticket, since: rec.first_at || null, last_status: rec.last_status || null } : null;
}
/** A copy of an answer body with the settle ticket replaced (for printing). */
export function redactTicket(body) {
  if (!body || typeof body !== 'object' || !('settle_ticket' in body)) return body;
  return { ...body, settle_ticket: '<kept in the pending-purchase state file>' };
}
const settled = (r) => r.status >= 200 && r.status < 300;
const notCharged = (r) => !!(r.body && typeof r.body === 'object' && r.body.charged === false);
// Review 1211d I-1: a refusal that invites a retry (429, any 5xx, a Retry-After, or retryable:true) is not final.
const retryable = (r) => r.status === 429 || r.status >= 500 || String(r.retryAfter || '').trim() !== ''
  || !!(r.body && typeof r.body === 'object' && r.body.retryable === true);
function retryAfterS(r) { const v = String(r.retryAfter || '').trim(); return /^\d+$/.test(v) ? Number(v) : null; }

const EXPECT_FIELDS = ['payTo', 'amount', 'asset', 'network', 'scheme'];

/**
 * expect (review 1211 M-4): the offer the operator confirmed (from a dry run). When given, all five fields are required and
 * the live 402's offer must match each exactly (addresses case-insensitively), or nothing is signed.
 */
export async function buy({ url, maxUsdc = DEFAULT_MAX_USDC, dryRun = false, method = 'GET', data = null, rpcUrl = DEFAULT_RPC, env = {}, expect = null,
  stateFile = null, resends = DEFAULT_RESENDS, maxWaitS = DEFAULT_MAX_WAIT_S, resumeOnly = false, lockWaitMs = DEFAULT_LOCK_WAIT_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  assertSafeUrl(url, 'target url');
  assertSafeUrl(rpcUrl, 'rpc url');
  const maxAtomic = parseUsdc(maxUsdc);
  if (maxAtomic <= 0n) throw new BuyerRefusal('bad_amount', 'The maximum must be above zero.');
  if (maxAtomic > HARD_CEILING_ATOMIC) throw new BuyerRefusal('max_above_ceiling', `--max-usdc ${maxUsdc} is above the compiled ceiling of ${HARD_CEILING_ATOMIC} atomic (0.01 USDC).`);
  if (expect !== null && (typeof expect !== 'object' || EXPECT_FIELDS.some((k) => typeof expect[k] !== 'string' || !expect[k]))) {
    throw new BuyerRefusal('bad_expect', 'expect needs payTo, amount, asset, network and scheme as strings.');
  }
  const init = { method, redirect: 'manual', headers: data ? { 'content-type': 'application/json' } : {}, body: data || undefined };
  const file = stateFileOf(env, stateFile);
  const key = routeKey(method, url, data);
  const route = String(method).toUpperCase() + ' ' + url;

  // Sends the payment header (plus the settle ticket once the rail gave one) and keeps the state file in step with the
  // answer. Re-sends the SAME signed payment while the rail answers "uncertain, retry after N s" (N <= maxWaitS), at most
  // `resends` times. Never signs anything.
  const settleLoop = async (header, resumed) => {
    let rec = readState(file)[key] || {};
    let out, n = 0;
    for (;;) {
      const sentTicket = !!rec.ticket;
      const headers = { ...init.headers, 'PAYMENT-SIGNATURE': header, ...(rec.ticket ? { 'X-SETTLE-TICKET': rec.ticket } : {}) };
      out = await readResponse(await fetch(url, { ...init, headers }));
      // Review 1211d I-1: charged:false clears only the FIRST send of this payment (no ticket, not a resume), and only
      // when the refusal is final. Any re-send that meets charged:false stays pending: the payment may be on chain.
      const firstSend = !resumed && n === 0 && !sentTicket;
      if (settled(out) || (notCharged(out) && firstSend && !retryable(out))) {
        let cleared = true; try { await withLock(file, lockWaitMs, () => dropPending(file, key)); } catch { cleared = false; }
        return { paid: true, resumed, resends: n, pending: false, ...(cleared ? {} : { stateCleanupFailed: file }), ...out };
      }
      const b = out.body && typeof out.body === 'object' ? out.body : {};
      const t = typeof b.settle_ticket === 'string' ? b.settle_ticket.trim().toLowerCase() : '';
      rec = { ...rec, ...(TICKET_RE.test(t) ? { ticket: t } : {}), ...(typeof b.tx_hash === 'string' && b.tx_hash ? { tx_hash: b.tx_hash } : {}), last_status: out.status };
      let saved = true;
      try { await withLock(file, lockWaitMs, () => putPending(file, key, rec)); } catch { saved = false; }
      const wait = retryAfterS(out);
      // Review 1211d I-1: a charged:false refusal (made before the rail read the payment, e.g. 429 rate_limited) is not
      // re-sent in this run; the purchase stays pending and the next run re-sends it. Only "uncertain" answers loop here.
      if (!saved || notCharged(out) || n >= resends || wait === null || wait > maxWaitS) return { paid: true, resumed, resends: n, pending: true, pendingSaved: saved, stateFile: file, ...out };
      n++;
      await sleep(wait * 1000);
    }
  };

  // Review 1211d M-1: one run at a time per state file from the prior-state check through sign and persist. Released
  // before the payment is sent, so a second run waits, then finds this run's entry and re-sends it (never signs again).
  const release = dryRun ? () => {} : await lockState(file, lockWaitMs);
  let header;
  try { header = await prepare(); } finally { release(); }
  return typeof header === 'string' ? settleLoop(header, false) : header && header.resume ? settleLoop(header.resume, true) : header;

  async function prepare() {
  // A purchase already paid on this route and not yet resolved: re-send THAT payment, never sign another one.
  const prior = readState(file)[key];
  if (prior && typeof prior.header === 'string') {
    if (dryRun) return { dryRun: true, paid: false, pending: pendingFor({ url, method, data, env, stateFile }) };
    return { resume: prior.header };
  }
  if (resumeOnly) throw new BuyerRefusal('nothing_to_resume', `No pending purchase for ${route} in ${file}. Nothing was sent.`);

  const first = await fetch(url, init);
  if (first.status >= 300 && first.status < 400) throw new BuyerRefusal('redirect_refused', 'Redirects are not followed before payment.');
  if (first.status !== 402) return { paid: false, ...(await readResponse(first)) };

  const challenge = await readChallenge(first);
  const offer = selectOffer(challenge, maxAtomic);
  if (expect) {
    const same = (k) => (k === 'payTo' || k === 'asset') ? String(offer[k]).toLowerCase() === String(expect[k]).toLowerCase() : String(offer[k]) === String(expect[k]);
    const changed = EXPECT_FIELDS.filter((k) => !same(k));
    if (changed.length) throw new BuyerRefusal('offer_changed', `The 402 differs from the one you confirmed (${changed.join(', ')}). Nothing was signed.`);
  }
  const now = Math.floor(Date.now() / 1000);
  const validUntil = now + Math.min(offer.maxTimeoutSeconds, 120);

  if (dryRun) return { dryRun: true, paid: false, plan: plan(offer, validUntil) };

  const signer = await loadSigner(env, { maxUsdcAtomic: maxAtomic });
  const chain = await rpc(rpcUrl, 'eth_chainId', []);
  if (parseInt(chain, 16) !== CHAIN_ID) throw new BuyerRefusal('rpc_chain_mismatch', `RPC reports chain ${parseInt(chain, 16)}, expected ${CHAIN_ID}.`);
  const latest = await rpc(rpcUrl, 'eth_getTransactionCount', [signer.address, 'latest']);
  const pending = await rpc(rpcUrl, 'eth_getTransactionCount', [signer.address, 'pending']);
  if (latest !== pending) throw new BuyerRefusal('pending_tx', 'The payer has a pending transaction; the spec forbids signing while one is pending.');
  const gp = BigInt(await rpc(rpcUrl, 'eth_gasPrice', []));
  const tip = BigInt(await rpc(rpcUrl, 'eth_maxPriorityFeePerGas', []));

  const p = plan(offer, validUntil);
  const tx = {
    type: 'eip1559', chainId: CHAIN_ID, to: USDC, value: 0n, gas: GAS_LIMIT, data: p.tx.data,
    nonce: parseInt(latest, 16), maxFeePerGas: gp * 2n, maxPriorityFeePerGas: tip, // live rpc 2026-12-11: gasPrice 32376 gwei, priorityFee 1 gwei
    accessList: p.tx.accessList
  };
  checkPaymentTx(tx, maxAtomic);   // review 1211 M-3: the buyer itself refuses anything above its cap
  checkTxFees(tx);                 // review 1211b M-B: and any gas or fee above the compiled ceilings (hostile RPC)
  const signedTransaction = await signer.signTransaction(tx);
  if (typeof signedTransaction !== 'string' || !/^0x02[0-9a-fA-F]+$/.test(signedTransaction)) throw new BuyerRefusal('bad_signature_output', 'Signer did not return a type-2 signed transaction.');

  const envelope = { x402Version: 2, ...(challenge.resource ? { resource: challenge.resource } : {}), accepted: offer, payload: { signedTransaction } };
  const header = Buffer.from(JSON.stringify(envelope)).toString('base64');
  // Review 1211c I-2: recorded BEFORE it is sent, so a crash or a lost answer can never lead to a second signature.
  try { putPending(file, key, { route, header, ticket: null, tx_hash: null, first_at: new Date().toISOString() }); }
  catch (e) { throw new BuyerRefusal('state_unwritable', `Cannot record the purchase in ${file} (${e && e.code || e && e.message}); refusing to send the payment. Nothing was sent.`); }
  return header;
  }
}

/**
 * Review 1211d M-2: drop a pending purchase the rail will never resolve. Re-sends the recorded payment once (with its settle
 * ticket, never signing anything) and clears the entry ONLY when the rail's answer is no longer "unknown" for it:
 *   2xx (delivered now), 409 already_delivered, 409 settlement_stalled with retryable:false, or settlement_ticket_required
 *   (without retryable:true). Every other answer (charged "unknown", any charged:false pre-payment refusal, retryable,
 *   redirects) is refused with abandon_refused and the entry, ticket included, stays. Runs under the state lock.
 */
export async function abandon({ url, method = 'GET', data = null, env = {}, stateFile = null, lockWaitMs = DEFAULT_LOCK_WAIT_MS }) {
  assertSafeUrl(url, 'target url');
  const file = stateFileOf(env, stateFile);
  const key = routeKey(method, url, data);
  const route = String(method).toUpperCase() + ' ' + url;
  return withLock(file, lockWaitMs, async () => {
    const rec = readState(file)[key];
    if (!rec || typeof rec.header !== 'string') throw new BuyerRefusal('nothing_to_abandon', `No pending purchase for ${route} in ${file}. Nothing was sent.`);
    const headers = { ...(data ? { 'content-type': 'application/json' } : {}), 'PAYMENT-SIGNATURE': rec.header, ...(rec.ticket ? { 'X-SETTLE-TICKET': rec.ticket } : {}) };
    const out = await readResponse(await fetch(url, { method, redirect: 'manual', headers, body: data || undefined }));
    const b = out.body && typeof out.body === 'object' ? out.body : {};
    const reason = settled(out) ? 'delivered'
      : (out.status === 409 && b.error === 'already_delivered') ? 'already_delivered'
      : (b.error === 'settlement_stalled' && b.retryable === false) ? 'settlement_stalled'
      : (b.error === 'settlement_ticket_required' && b.retryable !== true) ? 'settlement_ticket_required'
      : null;
    if (!reason) {
      const t = typeof b.settle_ticket === 'string' ? b.settle_ticket.trim().toLowerCase() : '';
      try { putPending(file, key, { ...(TICKET_RE.test(t) ? { ticket: t } : {}), last_status: out.status }); } catch { /* the entry is still there */ }
      throw new BuyerRefusal('abandon_refused', `The rail still answers HTTP ${out.status} ${b.error || ''} (charged ${JSON.stringify(b.charged)}) for this payment, so it may still be credited. The pending purchase was kept; re-run the purchase to resume it.`);
    }
    dropPending(file, key);
    return { cleared: true, reason, route, tx_hash: rec.tx_hash || null, status: out.status, body: redactTicket(out.body) };
  });
}
