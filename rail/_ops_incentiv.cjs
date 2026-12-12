'use strict';
// Incentiv Mainnet (eip155:24101) USDC lane for the Genesis402 x402 rail.
//
// Source of every Incentiv fact below: docs/incentiv/GROUND-TRUTH.md (read 2026-12-11 from Incentiv's own
// published spec and facilitator). Nothing in here is advertised unless INCENTIV_ENABLED is exactly "true".
//
//   INCENTIV_ENABLED          "true" to switch the lane on. Anything else (or unset) = off, byte-identical to before.
//   INCENTIV_PAYTO            our receiving address on Incentiv. No default. Unset or malformed => lane not advertised.
//   INCENTIV_FACILITATOR_URL  default https://x402.incentiv.io (https only; plain http only for loopback tests)
//   INCENTIV_USDC_ADDRESS     default 0x16e43840d8D79896A389a3De85aB0B0210C05685
//   INCENTIV_RPC_URL          REQUIRED JSON-RPC (https only; http only for loopback tests), e.g. https://rpc.incentiv.io
//                             (GROUND-TRUTH). Unset => lane not ready (incentiv_rpc_unset) and absent from the 402
//                             (review R2-3). A payment whose settle outcome is unknown (already_settled) is delivered
//                             only after its on-chain receipt confirms the USDC transfer; the facilitator's word alone
//                             never delivers.
//   GENESIS402_INCENTIV_PENDING  pending-settle store (default: beside the owed ledger, <owed>.incentiv-pending.json)
//   INCENTIV_SENDING_STALE_MS    age after which a record still in "sending" is treated as stalled (a crash between the
//                             claim and the /settle answer): default 600000 (10 min). Positive integer only.
//
//   INCENTIV_USEROP_ENABLED   "true" to ALSO offer incentiv-userop (Incentiv smart accounts, gas in USDC via the
//                             paymaster). Anything else = only incentiv-eoa-tx is offered (the behaviour before 2026-12-12).
//   INCENTIV_PAYMASTER_ADDRESS default 0x43000f785EB43BcB4961C5c70276eD00e088972c (@incentiv/x402 0.2.1 MAINNET.paymaster)
//
// SCHEMES: incentiv-eoa-tx always; incentiv-userop only with INCENTIV_USEROP_ENABLED. Review I-4 refused userop because
// its callData shape was undocumented. Incentiv SPEC.md section 4.3 (read 2026-12-12) and @incentiv/x402 0.2.1
// (decode.js decodePaymentOp, userop.js computeUserOpHash / paymentNonceKey) now define it, so the rail checks a user
// operation itself: it recomputes the EntryPoint v0.7 hash, checks the nonce lane binds the deadline, decodes
// executeBatch canonically (one transfer of exactly `amount` to `payTo`, plus the paymaster's gas transfer when a
// paymaster is used), and delivers only after the chain shows the UserOperationEvent succeeded with that exact USDC
// Transfer inside it. The owner's signature is checked by the facilitator and the EntryPoint; a bad signature cannot
// move money, so it cannot make this rail deliver.
//
// DESIGN RULES (same as _ops_rails.cjs):
//   * Price, asset, payTo, network and scheme are SERVER-side. The payer's payload never sets them; it is compared to
//     our requirements and refused on any difference.
//   * The facilitator is a third party. Anything but a clean answer fails CLOSED: no work is delivered.
//   * Amounts are integer base units (6 decimals) carried as decimal strings / BigInt. Never a float on the money path.
//   * No new npm dependency. The facilitator is called over its HTTP API; viem (already a dependency of this package)
//     is used only to decode the payer's signed transaction as a local cross-check.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const NETWORK = 'eip155:24101';
const CHAIN_ID = 24101;
const SCHEME_EOA = 'incentiv-eoa-tx';
const SCHEME_USEROP = 'incentiv-userop';
const SCHEMES = [SCHEME_USEROP, SCHEME_EOA];   // the facilitator's schemes (SPEC); what we OFFER is OFFERED below
const OFFERED = [SCHEME_EOA];                    // review I-4: userop is not offered (see header)
const DEFAULT_USDC = '0x16e43840d8D79896A389a3De85aB0B0210C05685';
const ENTRY_POINT = '0x3eC61c5633BBD7Afa9144C6610930489736a72d4';   // ERC-4337 v0.7, Incentiv SPEC.md section 1
const DEFAULT_FACILITATOR = 'https://x402.incentiv.io';
const LANE_KEY = 'incentiv:usdc';
const MAX_TIMEOUT_SECONDS = 120;       // SPEC 2.1: positive integer, capped at 300; 120 recommended
const MAX_GAS = 120000n;               // SPEC 3.3 item 3
const DEADLINE_SKEW_S = 5;             // SPEC 2.2
const TRANSFER_SELECTOR = '0xa9059cbb';
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';   // keccak256("Transfer(address,address,uint256)")
const SENDING_STALE_MS = 10 * 60000;   // review 1211c M-1 default
const DEFAULT_PAYMASTER = '0x43000f785EB43BcB4961C5c70276eD00e088972c';   // @incentiv/x402 0.2.1 constants.js MAINNET.paymaster
// keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)"), EntryPoint v0.7
const USEROP_EVENT_TOPIC = '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f';
const USEROP_LOG_WINDOW = 20000;       // blocks searched back for a lost user operation's event
const HASH32 = /^0x[0-9a-fA-F]{64}$/;
/** The schemes this rail offers under cfg: incentiv-eoa-tx always, incentiv-userop when switched on. */
function offeredFor(cfg) { return cfg && cfg.userop ? [SCHEME_EOA, SCHEME_USEROP] : OFFERED.slice(); }

// ---------------- config ----------------
function isLoopback(h) { return h === '127.0.0.1' || h === 'localhost' || h === '[::1]'; }

function config(env) {
  const e = env || process.env;
  const enabled = e.INCENTIV_ENABLED === 'true';   // review 1211 M-1: exactly "true", no trimming ("true " stays off)
  const payTo = ADDR.test(String(e.INCENTIV_PAYTO || '').trim()) ? String(e.INCENTIV_PAYTO).trim() : null;
  const usdcRaw = String(e.INCENTIV_USDC_ADDRESS || '').trim();
  const usdc = usdcRaw ? (ADDR.test(usdcRaw) ? usdcRaw : null) : DEFAULT_USDC;
  const urlRaw = String(e.INCENTIV_FACILITATOR_URL || '').trim() || DEFAULT_FACILITATOR;
  let facilitatorUrl = null;
  try {
    const u = new URL(urlRaw);
    if (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u.hostname))) facilitatorUrl = urlRaw.replace(/\/+$/, '');
  } catch (err) { /* stays null */ }
  const rpcRaw = String(e.INCENTIV_RPC_URL || '').trim();
  let rpcUrl = null, rpcBad = false;
  if (rpcRaw) {
    try { const u = new URL(rpcRaw); if (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u.hostname))) rpcUrl = rpcRaw.replace(/\/+$/, ''); else rpcBad = true; } catch (err) { rpcBad = true; }
  }
  const problems = [];
  if (enabled && !payTo) problems.push('incentiv_pay_to_unset');
  if (enabled && !usdc) problems.push('incentiv_usdc_address_malformed');
  if (enabled && !facilitatorUrl) problems.push('incentiv_facilitator_url_invalid');
  if (enabled && !rpcRaw) problems.push('incentiv_rpc_unset');
  if (enabled && rpcBad) problems.push('incentiv_rpc_url_invalid');
  // Review 1211c M-1: past this age a "sending" record is stalled, not in progress (positive integer ms, else the default).
  const staleRaw = String(e.INCENTIV_SENDING_STALE_MS || '').trim();
  const sendingStaleMs = /^[1-9][0-9]*$/.test(staleRaw) ? Number(staleRaw) : SENDING_STALE_MS;
  const userop = e.INCENTIV_USEROP_ENABLED === 'true';
  const pmRaw = String(e.INCENTIV_PAYMASTER_ADDRESS || '').trim();
  const paymaster = pmRaw ? (ADDR.test(pmRaw) ? pmRaw : null) : DEFAULT_PAYMASTER;
  if (enabled && userop && !paymaster) problems.push('incentiv_paymaster_address_malformed');
  return { enabled, payTo, usdc, facilitatorUrl, rpcUrl, problems, sendingStaleMs, userop, paymaster, ready: enabled && problems.length === 0 };
}
function isEnabled(env) { return config(env).enabled; }

// ---------------- amounts: integer base units, no float arithmetic ----------------
/** USD price -> USDC atomic units (6 decimals) as a decimal string, or null when not a positive amount. */
function priceAtomic(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n) || n <= 0) return null;
  const s = n.toFixed(6);                 // rounds to micro-USD once, then pure string/BigInt from here
  const [whole, frac] = s.split('.');
  const atomic = BigInt(whole) * 1000000n + BigInt(frac);
  return atomic > 0n ? atomic.toString() : null;
}

// ---------------- HTTP boundary ----------------
function httpJson(method, url, body, timeoutMs, deps) {
  const d = deps || {};
  if (typeof d.request === 'function') return d.request(method, url, body, timeoutMs);
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'http:' ? http : https;
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = lib.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443), path: u.pathname + (u.search || ''), method,
      headers: Object.assign({ Accept: 'application/json' }, payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 262144) { req.destroy(new Error('response_too_large')); } });
      res.on('end', () => {
        let json = null; try { json = JSON.parse(data); } catch (err) { /* json stays null */ }
        resolve({ status: res.statusCode, json, raw: data.slice(0, 200) });
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.on('close', () => clearTimeout(timer));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// ---------------- readiness (consulted by rails.readiness) ----------------
/**
 * null when the lane is off: callers must then leave readiness untouched (byte-identical to before).
 * Otherwise a lane status. Payable only if config is complete AND the facilitator answers /health ok AND /supported
 * lists both schemes on eip155:24101. Any doubt => not payable (the 402 simply does not offer the lane).
 */
async function laneStatus(deps, env) {
  const cfg = config(env);
  if (!cfg.enabled) return null;
  if (!cfg.ready) return { payable: false, reason: cfg.problems[0] };
  // Review R2-2: a corrupt pending store is an error state. The lane stays out of the 402 until it is repaired.
  const store = (deps && deps.store) || pendingStore(env);
  if (typeof store.health === 'function' && store.health() !== 'ok') return { payable: false, reason: 'incentiv_pending_store_corrupt' };
  try {
    const h = await httpJson('GET', cfg.facilitatorUrl + '/health', undefined, 8000, deps);
    if (h.status !== 200 || !h.json || h.json.status !== 'ok') return { payable: false, reason: 'incentiv_facilitator_degraded', detail: 'health ' + h.status };
    const s = await httpJson('GET', cfg.facilitatorUrl + '/supported', undefined, 8000, deps);
    const kinds = (s.status === 200 && s.json && Array.isArray(s.json.kinds)) ? s.json.kinds : [];
    const has = (sch) => kinds.some((k) => k && k.scheme === sch && k.network === NETWORK && Number(k.x402Version) === 2);
    if (!offeredFor(cfg).every(has)) return { payable: false, reason: 'incentiv_facilitator_scheme_unsupported' };
  } catch (err) {
    return { payable: false, reason: 'incentiv_facilitator_unreachable', detail: String(err && err.message || err).slice(0, 80) };
  }
  return { payable: true, settle_via: 'incentiv-facilitator', facilitator: cfg.facilitatorUrl, payTo: cfg.payTo, asset: cfg.usdc, schemes: offeredFor(cfg) };
}

// ---------------- requirements / accepts ----------------
function requirementsFor(scheme, atomic, cfg) {
  const req = { scheme, network: NETWORK, asset: cfg.usdc, amount: String(atomic), payTo: cfg.payTo, maxTimeoutSeconds: MAX_TIMEOUT_SECONDS, extra: {} };
  if (scheme === SCHEME_USEROP) req.extra = { entryPoint: ENTRY_POINT };
  return req;
}
/** accepts[] entries for a payable lane status. [] when the lane is not payable or the price is not representable. */
function acceptsFor(lane, priceUsd, env) {
  if (!lane || lane.payable !== true) return [];
  const cfg = config(env);
  if (!cfg.ready) return [];
  const atomic = priceAtomic(priceUsd);
  if (!atomic) return [];
  return offeredFor(cfg).map((s) => requirementsFor(s, atomic, cfg));
}

// ---------------- local cross-check of the payer's payload ----------------
// charged: false ONLY where nothing of this payment was broadcast; 'unknown' wherever money may have moved (review I-1).
const refuse = (reason, message, extra) => Object.assign({ ok: false, httpStatus: 402, error: 'payment_not_verified', reason, charged: false, message: message || 'The payment does not match what this rail quoted. Nothing was charged by this refusal.' }, extra || {});

function sameAddr(a, b) { return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase(); }

function payloadOf(payment) { return payment && typeof payment === 'object' ? payment.payload : null; }

/** The deadline marker access-list address (SPEC 3.3 item 4): "x402" + validUntil uint64 BE + 8 zero bytes. */
function markerAddress(validUntil) {
  const b = Buffer.alloc(20);
  b.write('x402', 0, 'ascii');
  b.writeBigUInt64BE(BigInt(validUntil), 4);
  return '0x' + b.toString('hex');
}
function markerDeadline(address) {
  const b = Buffer.from(String(address).replace(/^0x/, ''), 'hex');
  if (b.length !== 20 || b.subarray(0, 4).toString('ascii') !== 'x402' || !b.subarray(12).every((x) => x === 0)) return null;
  return Number(b.readBigUInt64BE(4));
}

function decodeEoa(signedTransaction) {
  const { parseTransaction, recoverTransactionAddress } = require('viem');
  const tx = parseTransaction(signedTransaction);
  return { tx, recover: () => recoverTransactionAddress({ serializedTransaction: signedTransaction }) };
}

/** Checks everything we can without the chain. Returns { ok:true, payer? } or a refusal. */
async function checkLocal(payment, req, nowS, opts) {
  // opts.ignoreDeadline (review 1211 C-1): the rail's own record says this payment may already be on chain, so a passed
  // deadline must not turn it away: it is resolved from the record and the chain instead.
  const ignoreDeadline = !!(opts && opts.ignoreDeadline);
  if (!payment || typeof payment !== 'object') return refuse('invalid_payload');
  if (Number(payment.x402Version) !== 2) return refuse('invalid_x402_version');
  const a = payment.accepted;
  if (!a || typeof a !== 'object') return refuse('invalid_payment_requirements', 'The payment carries no accepted requirements.');
  if (a.network !== NETWORK) return refuse('invalid_network', 'This lane accepts ' + NETWORK + ' only.');
  if (a.scheme !== req.scheme) return refuse('invalid_scheme');
  if (!sameAddr(a.asset, req.asset)) return refuse('asset_mismatch', 'The payment names a different asset than the one quoted.');
  if (!sameAddr(a.payTo, req.payTo)) return refuse('payto_mismatch', 'The payment is addressed to a different recipient than the one quoted.');
  if (String(a.amount) !== req.amount) return refuse('amount_mismatch', 'The payment amount differs from the quoted amount.');
  const p = payloadOf(payment);
  if (!p || typeof p !== 'object') return refuse('invalid_payload');
  const maxFuture = Math.min(req.maxTimeoutSeconds, 300) + DEADLINE_SKEW_S;

  if (req.scheme === SCHEME_USEROP) {
    // opts.userop: the lane offers incentiv-userop (or this rail's record says this payment may already be on chain).
    if (!(opts && opts.userop)) {
      // Switched off: exactly the answers this rail gave before 2026-12-12 (review I-4 behaviour).
      const vu = Number(p.validUntil);
      if (!Number.isInteger(vu) || vu <= 0) return refuse('invalid_payload');
      if (vu <= nowS) return refuse('payment_expired');
      if (vu > nowS + maxFuture) return refuse('invalid_payment_requirements', 'The payment deadline is further out than this rail allows.');
      const sender = p.userOperation && p.userOperation.sender;
      if (!ADDR.test(String(sender || ''))) return refuse('invalid_payload');
      return refuse('scheme_not_offered', 'This rail does not accept incentiv-userop: it cannot check a user operation\'s transfer itself. Pay with incentiv-eoa-tx. Nothing was charged by this refusal.');
    }
    return checkUserOp(p, req, nowS, maxFuture, ignoreDeadline, (opts && opts.paymaster) || DEFAULT_PAYMASTER);
  }

  // incentiv-eoa-tx: decode the signed type-2 transaction and check it ourselves.
  if (typeof p.signedTransaction !== 'string' || !/^0x02[0-9a-fA-F]+$/.test(p.signedTransaction)) return refuse('invalid_payload');
  let d;
  try { d = decodeEoa(p.signedTransaction); } catch (err) { return refuse('invalid_payload', 'The signed transaction could not be decoded.'); }
  const tx = d.tx;
  if (tx.type !== 'eip1559') return refuse('invalid_payload');
  if (tx.chainId !== CHAIN_ID) return refuse('invalid_network', 'The transaction is signed for a different chain id.');
  if (!sameAddr(tx.to, req.asset)) return refuse('asset_mismatch', 'The transaction does not call the quoted asset contract.');
  if (tx.value !== undefined && tx.value !== 0n) return refuse('invalid_payload', 'The transaction must carry no native value.');
  if (typeof tx.gas === 'bigint' && tx.gas > MAX_GAS) return refuse('invalid_payload', 'The transaction gas limit is above 120000.');
  const data = String(tx.data || '').toLowerCase();
  if (!data.startsWith(TRANSFER_SELECTOR) || data.length !== 2 + 8 + 64 + 64) return refuse('invalid_payload', 'The transaction is not a plain USDC transfer.');
  const toWord = '0x' + data.slice(10 + 24, 10 + 64);
  const amtWord = BigInt('0x' + data.slice(10 + 64));
  if (!sameAddr(toWord, req.payTo)) return refuse('payto_mismatch', 'The transfer pays a different recipient than the one quoted.');
  if (amtWord !== BigInt(req.amount)) return refuse('amount_mismatch', 'The transfer amount differs from the quoted amount.');
  const al = tx.accessList;
  if (!Array.isArray(al) || al.length !== 1 || (al[0].storageKeys || []).length !== 0) return refuse('invalid_payload', 'The deadline marker is missing.');
  const vu = markerDeadline(al[0].address);
  if (vu === null) return refuse('invalid_payload', 'The deadline marker is malformed.');
  if (!ignoreDeadline && vu <= nowS) return refuse('payment_expired', 'The payment deadline has passed and this rail has no record of sending it. Sign a new payment. This refusal charged nothing.');
  if (!ignoreDeadline && vu > nowS + maxFuture) return refuse('invalid_payment_requirements', 'The payment deadline is further out than this rail allows.');
  let payer;
  try { payer = String(await d.recover()).toLowerCase(); } catch (err) { return refuse('invalid_signature'); }
  return { ok: true, payer, validUntil: vu };
}

// ---------------- incentiv-userop: decode and check a user operation ourselves ----------------
// Ported from @incentiv/x402 0.2.1 (MIT): userop.js opFromWire, computeUserOpHash, paymentNonceKey; decode.js decodePaymentOp.
const ABI_EXECUTE_BATCH = ['function executeBatch(address[] dest, uint256[] value, bytes[] func)'];
const ABI_TRANSFER = ['function transfer(address to, uint256 amount)'];
function viem() { return require('viem'); }

/** Parse a wire-format v0.7 user operation, rejecting anything malformed (throws). */
function opFromWire(w) {
  if (!w || typeof w !== 'object' || Array.isArray(w)) throw new Error('userOperation must be an object');
  const str = (k, req = true) => { const v = w[k]; if (v === undefined || v === null) { if (req) throw new Error('missing ' + k); return undefined; } if (typeof v !== 'string') throw new Error(k + ' not a string'); return v; };
  const hex = (k) => { const v = str(k); if (!/^0x([0-9a-fA-F]{2})*$/.test(v)) throw new Error(k + ' not even-length hex'); return v; };
  const addr = (k) => { const v = str(k); if (!ADDR.test(v)) throw new Error(k + ' not an address'); return v; };
  const big = (k, bits = 128) => { const v = str(k); if (!/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new Error(k + ' not a quantity'); const n = BigInt(v); if (n >= (1n << BigInt(bits))) throw new Error(k + ' too large'); return n; };
  const op = { sender: addr('sender'), nonce: big('nonce', 256), callData: hex('callData'), callGasLimit: big('callGasLimit'), verificationGasLimit: big('verificationGasLimit'),
    preVerificationGas: big('preVerificationGas', 256), maxFeePerGas: big('maxFeePerGas'), maxPriorityFeePerGas: big('maxPriorityFeePerGas'), signature: hex('signature') };
  if (str('factory', false)) { op.factory = addr('factory'); op.factoryData = hex('factoryData'); }
  if (str('paymaster', false)) { op.paymaster = addr('paymaster'); op.paymasterVerificationGasLimit = big('paymasterVerificationGasLimit'); op.paymasterPostOpGasLimit = big('paymasterPostOpGasLimit'); op.paymasterData = hex('paymasterData'); }
  return op;
}
/** EntryPoint v0.7 getUserOpHash, computed locally (lowercase hex). */
function computeUserOpHash(op, entryPoint, chainId) {
  const { keccak256, encodeAbiParameters, concatHex, pad, numberToHex } = viem();
  const pair = (hi, lo) => concatHex([pad(numberToHex(hi), { size: 16 }), pad(numberToHex(lo), { size: 16 })]);
  const initCode = op.factory ? concatHex([op.factory, op.factoryData || '0x']) : '0x';
  const pmData = op.paymaster ? concatHex([op.paymaster, pad(numberToHex(op.paymasterVerificationGasLimit || 0n), { size: 16 }), pad(numberToHex(op.paymasterPostOpGasLimit || 0n), { size: 16 }), op.paymasterData || '0x']) : '0x';
  const packed = keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }],
    [op.sender, op.nonce, keccak256(initCode), keccak256(op.callData), pair(op.verificationGasLimit, op.callGasLimit), op.preVerificationGas, pair(op.maxPriorityFeePerGas, op.maxFeePerGas), keccak256(pmData)]));
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }], [packed, entryPoint, BigInt(chainId)])).toLowerCase();
}
/** The 192-bit nonce key of one payment (SPEC 4.3 item 2), as a BigInt. */
function paymentNonceKey(paymentId, validUntil) {
  const { keccak256, encodeAbiParameters } = viem();
  return BigInt(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint64' }], [paymentId, BigInt(validUntil)]))) >> 64n;
}
/** One canonical ERC-20 transfer call with no native value: { token, to, amount } or null. */
function decodeTransferCall(call) {
  const { decodeFunctionData, encodeFunctionData, parseAbi } = viem();
  if (call.value !== 0n) return null;
  let d;
  try { d = decodeFunctionData({ abi: parseAbi(ABI_TRANSFER), data: call.data }); } catch (err) { return null; }
  if (d.functionName !== 'transfer') return null;
  const [to, amount] = d.args;
  if (encodeFunctionData({ abi: parseAbi(ABI_TRANSFER), functionName: 'transfer', args: [to, amount] }).toLowerCase() !== String(call.data).toLowerCase()) return null;
  return { token: call.to, to, amount };
}
/** The user operation's own hash from a payment, recomputed (never the payer's claimed value), or null. */
function userOpIdOf(payment) {
  try { return computeUserOpHash(opFromWire(payloadOf(payment).userOperation), ENTRY_POINT, CHAIN_ID); } catch (err) { return null; }
}
/** checkLocal for incentiv-userop. Returns { ok:true, payer, validUntil, userOpHash, paymaster } or a refusal. */
function checkUserOp(p, req, nowS, maxFuture, ignoreDeadline, paymaster) {
  const vu = Number(p.validUntil);
  if (!Number.isInteger(vu) || vu <= 0) return refuse('invalid_payload');
  if (!ignoreDeadline && vu <= nowS) return refuse('payment_expired', 'The payment deadline has passed and this rail has no record of sending it. Sign a new payment. This refusal charged nothing.');
  if (!ignoreDeadline && vu > nowS + maxFuture) return refuse('invalid_payment_requirements', 'The payment deadline is further out than this rail allows.');
  if (!HASH32.test(String(p.paymentId || ''))) return refuse('invalid_payload', 'paymentId must be 32 bytes of hex.');
  if (!HASH32.test(String(p.userOpHash || ''))) return refuse('invalid_payload', 'userOpHash must be 32 bytes of hex.');
  let op;
  try { op = opFromWire(p.userOperation); } catch (err) { return refuse('invalid_payload', 'The user operation is malformed (' + String(err.message).slice(0, 60) + ').'); }
  let hash;
  try { hash = computeUserOpHash(op, ENTRY_POINT, CHAIN_ID); } catch (err) { return refuse('invalid_payload'); }
  if (hash !== String(p.userOpHash).toLowerCase()) return refuse('invalid_payload', 'userOpHash is not the EntryPoint v0.7 hash of the user operation.');
  // The nonce lane binds paymentId AND validUntil into what the owner signed, so the deadline above is authenticated.
  let key;
  try { key = paymentNonceKey(p.paymentId, vu); } catch (err) { return refuse('invalid_payload'); }
  if ((op.nonce >> 64n) !== key) return refuse('invalid_payload', 'The nonce lane does not match paymentId and validUntil.');
  const { decodeFunctionData, encodeFunctionData, parseAbi } = viem();
  let d;
  try { d = decodeFunctionData({ abi: parseAbi(ABI_EXECUTE_BATCH), data: op.callData }); } catch (err) { return refuse('invalid_payload', 'callData is not executeBatch.'); }
  if (d.functionName !== 'executeBatch') return refuse('invalid_payload', 'callData is not executeBatch.');
  const [dest, value, func] = d.args;
  if (dest.length !== value.length || dest.length !== func.length) return refuse('invalid_payload');
  if (encodeFunctionData({ abi: parseAbi(ABI_EXECUTE_BATCH), functionName: 'executeBatch', args: [dest, value, func] }).toLowerCase() !== op.callData.toLowerCase()) return refuse('invalid_payload', 'callData is not canonical.');
  const calls = dest.map((to, i) => ({ to, value: value[i], data: func[i] }));
  let pay;
  if (op.paymaster) {
    if (!sameAddr(op.paymaster, paymaster)) return refuse('invalid_payload', 'The user operation names an unexpected paymaster.');
    if (op.paymasterData && op.paymasterData !== '0x') return refuse('invalid_payload', 'paymasterData must be empty.');
    if (calls.length !== 2) return refuse('invalid_payload', 'Expected the paymaster gas transfer and one payment.');
    const gas = decodeTransferCall(calls[0]);
    if (!gas || !sameAddr(gas.token, req.asset) || !sameAddr(gas.to, paymaster)) return refuse('invalid_payload', 'The first call must be the USDC gas transfer to the paymaster.');
    pay = decodeTransferCall(calls[1]);
  } else {
    if (calls.length !== 1) return refuse('invalid_payload', 'Expected exactly one payment call.');
    pay = decodeTransferCall(calls[0]);
  }
  if (!pay) return refuse('invalid_payload', 'The payment call is not a plain transfer.');
  if (!sameAddr(pay.token, req.asset)) return refuse('asset_mismatch', 'The payment call does not transfer the quoted asset.');
  if (!sameAddr(pay.to, req.payTo)) return refuse('payto_mismatch', 'The payment call pays a different recipient than the one quoted.');
  if (pay.amount !== BigInt(req.amount)) return refuse('amount_mismatch', 'The payment call amount differs from the quoted amount.');
  return { ok: true, payer: op.sender.toLowerCase(), validUntil: vu, userOpHash: hash };
}

/**
 * Confirms a user operation on chain: its UserOperationEvent (topic userOpHash, sender) reports success, and an exact
 * USDC Transfer(sender -> payTo, atomic) sits inside it (after the previous UserOperationEvent of the bundle, before its
 * own). txHint: the bundle tx the facilitator reported; without it the EntryPoint's recent logs are searched.
 * { state: 'confirmed' | 'reverted' | 'not_found' | 'unreachable' | 'mismatch', tx?, detail? }
 */
async function confirmUserOpOnChain(userOpHash, sender, cfg, atomic, deps, timeoutMs, txHint) {
  const rpc = async (method, params) => {
    const r = await httpJson('POST', cfg.rpcUrl, { jsonrpc: '2.0', id: 1, method, params }, timeoutMs || 10000, deps);
    if (r.status !== 200 || !r.json || r.json.error) throw new Error('rpc ' + r.status);
    return r.json.result;
  };
  const word = (a) => '0x' + '0'.repeat(24) + String(a).toLowerCase().replace(/^0x/, '');
  let tx = TX_HASH.test(String(txHint || '')) ? String(txHint).toLowerCase() : null;
  try {
    if (!tx) {
      const head = Number(BigInt(await rpc('eth_blockNumber', [])));
      const from = '0x' + Math.max(0, head - USEROP_LOG_WINDOW).toString(16);
      const logs = await rpc('eth_getLogs', [{ address: ENTRY_POINT, fromBlock: from, toBlock: 'latest', topics: [USEROP_EVENT_TOPIC, userOpHash] }]);
      if (!Array.isArray(logs)) return { state: 'unreachable', detail: 'logs not an array' };
      const hit = logs.find((l) => l && !l.removed && TX_HASH.test(String(l.transactionHash || '')));
      if (!hit) return { state: 'not_found' };
      tx = String(hit.transactionHash).toLowerCase();
    }
    const rc = await rpc('eth_getTransactionReceipt', [tx]);
    if (rc === null || rc === undefined) return { state: 'not_found', tx };
    if (typeof rc !== 'object' || String(rc.transactionHash || '').toLowerCase() !== tx) return { state: 'unreachable', detail: 'receipt for another tx' };
    if (String(rc.status) !== '0x1') return { state: 'mismatch', tx, detail: 'bundle tx status ' + String(rc.status).slice(0, 10) };
    const logs = Array.isArray(rc.logs) ? rc.logs : [];
    const topics = (l) => (l && Array.isArray(l.topics) ? l.topics : []).map((x) => String(x).toLowerCase());
    const isOpEvent = (l) => sameAddr(l.address, ENTRY_POINT) && topics(l)[0] === USEROP_EVENT_TOPIC;
    const mine = logs.findIndex((l) => isOpEvent(l) && topics(l)[1] === userOpHash && topics(l)[2] === word(sender));
    if (mine < 0) return { state: 'mismatch', tx, detail: 'no UserOperationEvent for this operation in the bundle' };
    const data = String(logs[mine].data || '').replace(/^0x/, '');
    if (data.length < 64 * 4) return { state: 'mismatch', tx, detail: 'UserOperationEvent data too short' };
    const success = BigInt('0x' + data.slice(64, 128));
    if (success === 0n) return { state: 'reverted', tx };
    if (success !== 1n) return { state: 'mismatch', tx, detail: 'UserOperationEvent success flag malformed' };
    let prev = -1;
    for (let i = 0; i < mine; i++) if (isOpEvent(logs[i])) prev = i;
    const paid = logs.slice(prev + 1, mine).some((l) => {
      try {
        const tp = topics(l);
        return sameAddr(l.address, cfg.usdc) && tp.length === 3 && tp[0] === TRANSFER_TOPIC && tp[1] === word(sender) && tp[2] === word(cfg.payTo) && BigInt(l.data) === BigInt(atomic);
      } catch (err) { return false; }
    });
    return paid ? { state: 'confirmed', tx } : { state: 'mismatch', tx, detail: 'no exact USDC transfer to our payTo inside the operation' };
  } catch (err) {
    return { state: 'unreachable', detail: String(err && err.message || err).slice(0, 80) };
  }
}

// ---------------- pending-settle store (review C-1) ----------------
// One record per payment, keyed by its payment id (EOA: keccak256(signedTransaction), the tx hash the chain will use).
// Written BEFORE /settle is called, so a lost answer (timeout, reset, crash) is never mistaken for "nothing happened".
// States: sending -> settled | unknown | failed | disputed.
function pendingFile(env) {
  const e = env || {};
  if (e.GENESIS402_INCENTIV_PENDING) return e.GENESIS402_INCENTIV_PENDING;
  if (process.env.GENESIS402_INCENTIV_PENDING) return process.env.GENESIS402_INCENTIV_PENDING;
  const owedFile = process.env.GENESIS402_OWED || path.join(__dirname, 'data', 'owed.json');
  return owedFile.replace(/\.json$/i, '') + '.incentiv-pending.json';
}
// A corrupt or unreadable store is an ERROR, never "no record" (review R2-2): get() throws StoreCorrupt, put() refuses
// to overwrite it (the bytes are evidence), and laneStatus takes the lane out of the 402 until an operator repairs it.
// Writes are read-modify-write under an exclusive lock file, then temp + rename, so two processes cannot lose a record.
// Resolved records (settled, failed) are pruned past PRUNE_MAX_AGE_MS and beyond PRUNE_MAX_RECORDS (oldest first);
// unresolved ones (sending, unknown, disputed) are never pruned.
const PRUNE_MAX_AGE_MS = 30 * 86400000;
const PRUNE_MAX_RECORDS = 5000;
const LOCK_WAIT_MS = 3000, LOCK_STALE_MS = 15000;
const RESOLVED = new Set(['settled', 'failed']);
class StoreCorrupt extends Error { constructor(m) { super(m); this.code = 'INCENTIV_STORE_CORRUPT'; } }
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Windows reports a file that another process is renaming or deleting as EPERM/EACCES/EBUSY for a moment: retry those.
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']);
function retrying(fn) {
  for (let i = 0; ; i++) {
    try { return fn(); } catch (err) { if (!err || !TRANSIENT.has(err.code) || i >= 40) throw err; sleepSync(5 + Math.floor(Math.random() * 10)); }
  }
}

function pendingStore(env, opts) {
  const o = opts || {};
  const maxAge = o.maxAgeMs || PRUNE_MAX_AGE_MS, maxRecords = o.maxRecords || PRUNE_MAX_RECORDS;
  const file = pendingFile(env);
  const lockFile = file + '.lock';
  const load = () => {
    let raw;
    try { raw = retrying(() => fs.readFileSync(file, 'utf8')); } catch (err) { if (err && err.code === 'ENOENT') return {}; throw new StoreCorrupt('pending store unreadable: ' + (err && err.code)); }
    let db; try { db = JSON.parse(raw); } catch (err) { throw new StoreCorrupt('pending store is not valid JSON'); }
    if (!db || typeof db !== 'object' || Array.isArray(db)) throw new StoreCorrupt('pending store is not an object');
    return db;
  };
  // Review 1211c M-2: the lock file carries a random token. A stale lock (holder presumed dead) is stolen atomically:
  // its identity (inode, mtime, token) names a steal marker that is created with O_EXCL, so of every process that judged
  // THAT lock stale exactly one wins; the winner re-reads the lock and removes it only if it is still the same lock. A
  // process that saw a stale lock which was replaced meanwhile finds a different identity and never removes the new one.
  // O_EXCL create and unlink behave the same on Linux and Windows (NTFS). A marker left by a crashed stealer is itself
  // stale after LOCK_STALE_MS and is cleared the same way the lock is.
  const identity = () => {
    try {
      const st = fs.statSync(lockFile, { bigint: true });
      let tok = ''; try { tok = fs.readFileSync(lockFile, 'utf8').slice(0, 64); } catch (e) { if (e && e.code === 'ENOENT') return null; }
      return { id: crypto.createHash('sha256').update(String(st.ino) + ':' + String(st.mtimeNs) + ':' + String(st.size) + ':' + tok).digest('hex').slice(0, 24), mtimeMs: Number(st.mtimeMs) };
    } catch (e) { return null; }
  };
  const steal = () => {
    const seen = identity();
    if (!seen || Date.now() - seen.mtimeMs <= LOCK_STALE_MS) return;
    const marker = lockFile + '.steal-' + seen.id;
    let mfd;
    try { mfd = fs.openSync(marker, 'wx'); } catch (e) {
      try { if (Date.now() - fs.statSync(marker).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(marker); } catch (e2) { /* gone or raced */ }
      return;   // another process is stealing this same lock
    }
    try {
      const now = identity();
      if (now && now.id === seen.id) { try { fs.unlinkSync(lockFile); } catch (e) { /* already gone */ } }
    } finally { try { fs.closeSync(mfd); } catch (e) { /* ignore */ } try { fs.unlinkSync(marker); } catch (e) { /* ignore */ } }
  };
  const lock = () => {
    const until = Date.now() + LOCK_WAIT_MS;
    const token = crypto.randomBytes(16).toString('hex');
    for (;;) {
      try {
        const fd = fs.openSync(lockFile, 'wx');
        let wrote = token;
        try { fs.writeSync(fd, token); } catch (e) { wrote = ''; /* the token is identity only; an empty lock still locks */ }
        return { fd, token: wrote };
      } catch (err) {
        if (!err || (err.code !== 'EEXIST' && !TRANSIENT.has(err.code))) throw err;
        steal();
        if (Date.now() > until) throw new Error('pending store lock timeout');
        sleepSync(5 + Math.floor(Math.random() * 10));
      }
    }
  };
  // Removes the lock only while it is still ours (it may have been stolen as stale if this process stalled).
  const unlock = (l) => {
    if (!l) return;
    try { fs.closeSync(l.fd); } catch (e) { /* ignore */ }
    try { if (fs.readFileSync(lockFile, 'utf8').slice(0, 64) === l.token) fs.unlinkSync(lockFile); } catch (e) { /* gone */ }
  };
  // Read-modify-write under the lock, then temp + rename. fn(db) returns { write: bool, result }.
  const mutate = (fn) => {
    let l = null;
    try {
      l = lock();
      const db = load();
      const out = fn(db);
      if (out.write) {
        const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
        try { retrying(() => fs.renameSync(tmp, file)); } catch (err) { try { fs.unlinkSync(tmp); } catch (e) { /* best effort */ } throw err; }
      }
      return out.result;
    } finally { unlock(l); }
  };
  const prune = (db, keep) => {
    const now = Date.now();
    for (const [k, r] of Object.entries(db)) {
      if (k !== keep && r && RESOLVED.has(r.state) && now - Date.parse(r.updated_at || 0) > maxAge) delete db[k];
    }
    const resolved = Object.entries(db).filter(([k, r]) => k !== keep && r && RESOLVED.has(r.state))
      .sort((a, b) => String(a[1].updated_at || '').localeCompare(String(b[1].updated_at || '')));
    let over = Object.keys(db).length - maxRecords;
    for (const [k] of resolved) { if (over <= 0) break; delete db[k]; over--; }
  };
  return {
    file,
    /** The record for id, or null when there is none. Throws StoreCorrupt when the store cannot be read. */
    get(id) { return load()[id] || null; },
    /** 'ok' | 'corrupt' */
    health() { try { load(); return 'ok'; } catch (err) { return 'corrupt'; } },
    /**
     * Review 1211b I-A: compare-and-set. Writes rec (the submitter's record, with its bindings) only when no record for id
     * says the payment may already have moved; otherwise leaves the store untouched. Under the same lock as put().
     * { ok:true } | { ok:false, rec } (lost the race: rec is the first submitter's record) | { ok:false } (store failure).
     */
    claim(id, rec) {
      try {
        return mutate((db) => {
          if (db[id] && mayHaveMoved(db[id])) return { write: false, result: { ok: false, rec: db[id] } };
          db[id] = Object.assign({}, rec, { updated_at: new Date().toISOString() });
          prune(db, id);
          return { write: true, result: { ok: true } };
        });
      } catch (err) { return { ok: false }; }
    },
    /** false when the record could not be made durable (including: the store is corrupt, or the lock is held too long). */
    put(id, rec) {
      try {
        return mutate((db) => {
          db[id] = Object.assign({}, db[id] || {}, rec, { updated_at: new Date().toISOString() });
          prune(db, id);
          return { write: true, result: true };
        });
      } catch (err) { return false; }
    },
    /**
     * Review 1211c M-1 (operator only): a record stuck in "sending" for longer than staleMs is moved to "unknown" so it is
     * resolved like any lost answer: only its settle-ticket holder can be credited, and only after the chain confirms.
     * Never marks anything settled and never credits by itself. { ok:true, from, to } | { ok:false, reason }.
     */
    release(id, staleMs, nowMs) {
      try {
        return mutate((db) => {
          const r = db[id];
          if (!r) return { write: false, result: { ok: false, reason: 'not_found' } };
          if (r.state !== 'sending') return { write: false, result: { ok: false, reason: 'not_sending' } };
          if (sendingAge(r, nowMs) <= staleMs) return { write: false, result: { ok: false, reason: 'too_young' } };
          const at = new Date(nowMs || Date.now()).toISOString();
          db[id] = Object.assign({}, r, { state: 'unknown', reason: 'operator_released_stale_sending', released_at: at, updated_at: at });
          return { write: true, result: { ok: true, from: 'sending', to: 'unknown' } };
        });
      } catch (err) { return { ok: false, reason: 'store_unavailable', detail: String(err && err.message || err).slice(0, 80) }; }
    }
  };
}

/**
 * What the rail's own record says about a payment id. { ok:true, rec|null } or { ok:false } when the store cannot be read.
 * Works with any store exposing get(id) (tests inject in-memory stores).
 */
function readPrior(store, id) {
  try { return { ok: true, rec: store.get(id) || null }; } catch (err) { return { ok: false, detail: String(err && err.message || err).slice(0, 80) }; }
}
/** ms since a record was last written (updated_at, else first_at); Infinity when neither parses (treated as old). */
function sendingAge(rec, nowMs) {
  const at = Date.parse((rec && (rec.updated_at || rec.first_at)) || '');
  return Number.isFinite(at) ? (nowMs || Date.now()) - at : Infinity;
}
/** true when the record says this payment may have reached the chain (so "nothing was charged" would be false). */
function mayHaveMoved(rec) {
  if (!rec) return false;
  if (rec.state === 'failed') return BROADCAST_FAILURES.has(rec.reason) || rec.reason === 'tx_reverted_on_chain';
  return true;   // sending, unknown, disputed, settled, or anything unrecognised
}

/**
 * The payment id: EOA = keccak256 of the signed transaction (the tx hash the chain will use); userop = the EntryPoint v0.7
 * hash of the user operation, recomputed here. Lowercase, or null.
 */
function paymentIdOf(payment) {
  if (payment && payment.accepted && payment.accepted.scheme === SCHEME_USEROP) return userOpIdOf(payment);
  try {
    const st = payloadOf(payment).signedTransaction;
    if (typeof st !== 'string' || !/^0x[0-9a-fA-F]+$/.test(st)) return null;
    return require('viem').keccak256(st).toLowerCase();
  } catch (err) { return null; }
}

// ---------------- request binding (review 1211 I-1, review 1211b I-A/I-B) ----------------
// The signed transaction is public once broadcast, so holding it proves nothing about WHO is asking (same rule as the
// Base lane's X-SETTLE-TICKET, _ops_settle_base.cjs reconcile 'unbound'). The FIRST request that submits a payment
// claims it (compare-and-set, claimRecord) and records sha256 of a secret settle ticket beside it, handed back only in
// that request's own answer. The claim is immutable: a later request for the same tx never overwrites or clears it.
// A payment that may already be on chain is credited only to a re-send carrying that ticket (review 1211b I-B: the
// request parameters are public too, so "same task and parameters" is not proof; the Base lane credits only its
// submitter's id or ticket). sha256 of the request (ctx.bind) is kept for the operator, never used to credit.
// A record without a ticket (written before this rule) is never credited automatically: an operator resolves it.
const TICKET_RE = /^[0-9a-f]{32}$/;
const sha256hex = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const eqHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && a.length > 0 && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** sha256 of the request binding in ctx (ctx.bind, a string from the caller; '' when absent). */
function bindHash(ctx) { return sha256hex('incentiv-bind:' + String((ctx && typeof ctx.bind === 'string') ? ctx.bind : '')); }
/** The settle ticket presented by a re-send (ctx.ticket), when well formed, else null. */
function ticketOf(ctx) { const t = ctx && typeof ctx.ticket === 'string' ? ctx.ticket.trim().toLowerCase() : ''; return TICKET_RE.test(t) ? t : null; }
/** true when this request may be credited with the payment the record stands for. */
function boundTo(rec, ctx) {
  if (!rec) return false;
  const t = ticketOf(ctx);
  return !!(t && eqHex(sha256hex(t), rec.ticket_sha256));
}
/**
 * Compare-and-set claim of a payment id for the submitting request (review 1211b I-A). Uses store.claim when the store has
 * one (the file store, under its lock); otherwise get + put with no await between them (atomic within one process).
 * { ok:true } | { ok:false, rec } (another request claimed it first) | { ok:false } (store failure).
 */
function claimRecord(store, id, rec) {
  try {
    if (typeof store.claim === 'function') return store.claim(id, rec);
    const cur = store.get(id);
    if (cur && mayHaveMoved(cur)) return { ok: false, rec: cur };
    return { ok: store.put(id, rec) === true };
  } catch (err) { return { ok: false }; }
}

// ---------------- on-chain confirmation (INCENTIV_RPC_URL, required) ----------------
/**
 * Reads the receipt of txHash and checks a USDC Transfer(from payer, to payTo, value >= atomic) emitted by cfg.usdc.
 * { state: 'confirmed' | 'reverted' | 'not_found' | 'unreachable' | 'mismatch', detail? }
 */
async function confirmOnChain(txHash, cfg, atomic, payer, deps, timeoutMs) {
  let r;
  try { r = await httpJson('POST', cfg.rpcUrl, { jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [txHash] }, timeoutMs || 10000, deps); }
  catch (err) { return { state: 'unreachable', detail: String(err && err.message || err).slice(0, 80) }; }
  if (r.status !== 200 || !r.json || r.json.error) return { state: 'unreachable', detail: 'rpc ' + r.status };
  const rc = r.json.result;
  if (rc === null || rc === undefined) return { state: 'not_found' };
  if (typeof rc !== 'object') return { state: 'unreachable', detail: 'rpc result not an object' };
  if (typeof rc.transactionHash !== 'string' || !TX_HASH.test(rc.transactionHash)) return { state: 'unreachable', detail: 'receipt without a transactionHash' };
  if (rc.transactionHash.toLowerCase() !== txHash) return { state: 'mismatch', detail: 'receipt for another tx' };
  if (String(rc.status) === '0x0') return { state: 'reverted' };
  if (String(rc.status) !== '0x1') return { state: 'unreachable', detail: 'receipt status ' + String(rc.status).slice(0, 10) };
  const word = (a) => '0x' + '0'.repeat(24) + String(a).toLowerCase().replace(/^0x/, '');
  const ok = (Array.isArray(rc.logs) ? rc.logs : []).some((l) => {
    try {
      const tp = (l.topics || []).map((x) => String(x).toLowerCase());
      return sameAddr(l.address, cfg.usdc) && tp.length === 3 && tp[0] === TRANSFER_TOPIC && tp[2] === word(cfg.payTo)
        && (!payer || tp[1] === word(payer)) && BigInt(l.data) >= BigInt(atomic);
    } catch (err) { return false; }
  });
  return ok ? { state: 'confirmed' } : { state: 'mismatch', detail: 'no matching USDC transfer to our payTo' };
}

// ---------------- verify + settle through the facilitator ----------------
const RETRYABLE_SETTLE = new Set(['settle_timeout', 'settle_unrecorded', 'store_unavailable', 'already_settling']);
// Facilitator refusals that happen AFTER the transaction reached the chain (USDC did not move, but it was broadcast).
const BROADCAST_FAILURES = new Set(['tx_reverted', 'userop_reverted', 'payment_transfer_missing']);
// /verify answers that mean "this payment may already have been used": ask /settle, which resolves it (SPEC 2.3).
const VERIFY_MAYBE_SETTLED = new Set(['already_settled', 'already_settling', 'nonce_used']);
// Review 1211b I-B: only the settle ticket credits a re-send, so the answer that carries it says to send it back.
const UNKNOWN_MSG = 'We could not get a clean settlement answer, so nothing was delivered yet, and your payment MAY already be on chain. Re-send the exact same payment shortly with the header X-SETTLE-TICKET: <settle_ticket> from this answer (keep it private: only a re-send carrying it is credited). It is never settled twice, and once it is confirmed settled you receive your result exactly once.';
const UNKNOWN_MSG_NO_TICKET = 'We could not get a clean settlement answer, so nothing was delivered yet, and your payment MAY already be on chain. Re-send the exact same payment shortly with the X-SETTLE-TICKET from the first answer to it. If you never received that answer, write to the operator with the transaction hash. It is never settled twice.';
const unavailable = (reason, extra) => Object.assign({ ok: false, retryable: true, httpStatus: 503, error: 'incentiv_unavailable', reason, charged: false,
  message: 'The Incentiv facilitator could not give a clean answer before anything was sent, so this rail fails closed and delivers nothing. Nothing was charged. Retry shortly.' }, extra || {});
const uncertain = (reason, extra) => unavailable(reason, Object.assign({ charged: 'unknown', maybeBroadcast: true, message: (extra && extra.ticket) ? UNKNOWN_MSG : UNKNOWN_MSG_NO_TICKET }, extra || {}));

/**
 * Verify then settle one Incentiv payment. ctx: { priceUsd }. deps (tests only): { request, nowS, timeouts, store }.
 * Resolves { ok:true, txHash, payer, amount_usd, via, scheme, resolved? } or
 * { ok:false, httpStatus, error, reason, message, charged: false|'unknown', critical?, owe?, txHash?, paymentId? }.
 * owe:true means the facilitator reported money moved but its answer failed our checks: the caller records an owed ticket.
 * Never throws.
 */
async function settle(payment, ctx, deps, env) {
  const d = deps || {};
  try {
    const cfg = config(env);
    if (!cfg.ready) return notPayable(payment, cfg.problems[0] || 'incentiv_disabled', d, env);
    const atomic = priceAtomic(ctx && ctx.priceUsd);
    if (!atomic) return refuse('price_unrepresentable', 'This task price cannot be expressed in USDC base units.');
    const scheme = payment && payment.accepted && payment.accepted.scheme;
    if (!SCHEMES.includes(scheme)) return refuse('invalid_scheme', 'Supported schemes: ' + offeredFor(cfg).join(', ') + '.');
    const req = requirementsFor(scheme, atomic, cfg);          // OUR requirements, never the payer's
    const nowS = typeof d.nowS === 'number' ? d.nowS : Math.floor(Date.now() / 1000);
    // Review 1211 C-1: the rail's own record is read BEFORE the deadline check. A payment this rail may already have
    // broadcast is resolved (delivered, or owed) whatever its deadline says; only a payment it never sent is "expired".
    const id = paymentIdOf(payment);                            // == the tx hash the chain will record (review I-2)
    const store = d.store || pendingStore(env);
    const pr = id ? readPrior(store, id) : { ok: true, rec: null };   // review R2-2: unreadable store != "no record"
    const prior = pr.ok ? pr.rec : null;
    // A userop payment this rail may already have sent is still resolved after the switch is turned off.
    const useropOk = cfg.userop || !pr.ok || mayHaveMoved(prior);
    const local = await checkLocal(payment, req, nowS, { ignoreDeadline: !pr.ok || mayHaveMoved(prior), userop: useropOk, paymaster: cfg.paymaster });
    if (!local.ok) return local;
    if (scheme === SCHEME_USEROP && !useropOk) return refuse('scheme_not_offered');   // belt and braces
    const isOp = scheme === SCHEME_USEROP;
    // On-chain confirmation of THIS payment, either scheme. A userop's tx is the bundle that carried it.
    const confirm = (txHint) => isOp ? confirmUserOpOnChain(id, local.payer, cfg, atomic, d, t.rpc, txHint) : confirmOnChain(id, cfg, atomic, local.payer, d, t.rpc);
    if (!id) return refuse('invalid_payload');
    const t = Object.assign({ verify: 15000, settle: 70000, rpc: 10000 }, d.timeouts || {});
    const body = { x402Version: 2, paymentPayload: payment, paymentRequirements: req };
    const expired = typeof local.validUntil === 'number' && local.validUntil <= nowS;
    const resuming = !!prior && prior.state !== 'failed';
    // Review 1211 I-1: fresh = nothing of this payment may have moved through this rail yet, so THIS request becomes its
    // submitter and gets a new settle ticket. Otherwise the first submitter's bindings stand.
    const fresh = pr.ok && !mayHaveMoved(prior);
    const presented = ticketOf(ctx);
    const myTicket = fresh ? crypto.randomBytes(16).toString('hex') : (presented && prior && eqHex(sha256hex(presented), prior.ticket_sha256) ? presented : null);
    const ids = Object.assign({ paymentId: id }, myTicket ? { ticket: myTicket } : {});
    let verifyMaybeSettled = false;
    let claimed = false;   // this request holds the claim (it wrote the record with its own ticket)
    // Submitted earlier by another request of this rail (review 1211b I-A/I-B). Never a ticket, never an owed ticket, never
    // a write: the first submitter's record stands. While it is still in flight the answer says so plainly (as the Base lane).
    // Review 1211c M-1: a claim still "sending" after cfg.sendingStaleMs is stalled (the process that held it died between
    // the claim and the /settle answer). It is no longer "in progress": the answer stops saying retry and names the
    // operator path. Its record is not touched here; an operator releases it (docs/incentiv/TURN-ON.md).
    const OPERATOR_PATH = 'If you made this payment and never received any answer, write to the operator with the transaction hash.';
    const submittedEarlier = (rec) => (rec && rec.state === 'sending' && sendingAge(rec) > cfg.sendingStaleMs)
      ? { ok: false, httpStatus: 409, retryable: false, error: 'settlement_stalled', reason: 'incentiv_settle_stalled', charged: 'unknown', paymentId: id, txHash: id,
        message: 'This payment was submitted by an earlier request whose settlement never finished, so retrying will not help. If that request was yours and its answer carried a settle_ticket, re-send with X-SETTLE-TICKET. ' + OPERATOR_PATH + ' This refusal charged nothing more.' }
      : (rec && rec.state === 'settled')
      ? { ok: false, httpStatus: 409, error: 'payment_already_settled', reason: 'incentiv_payment_already_settled', charged: 'unknown', paymentId: id, txHash: id,
        message: 'This payment was already settled for an earlier request and cannot pay again. If that request was yours and its answer carried a settle_ticket, re-send with X-SETTLE-TICKET. This refusal charged nothing more.' }
      : (rec && rec.state === 'sending')
      ? { ok: false, httpStatus: 409, retryable: true, error: 'settlement_in_progress', reason: 'incentiv_settle_in_progress', charged: 'unknown', paymentId: id, txHash: id,
        message: 'This exact payment is already being settled by an earlier request. Use the answer to that first request: it carries your result or your settle_ticket. If it gave a settle_ticket, re-send with the header X-SETTLE-TICKET: <settle_ticket>. You are not charged twice. If you made this payment, never received any answer, and this answer persists for more than ' + Math.ceil(cfg.sendingStaleMs / 60000) + ' minutes, write to the operator with the transaction hash.' }
      : { ok: false, httpStatus: 402, error: 'settlement_ticket_required', reason: 'settlement_ticket_required', charged: 'unknown', paymentId: id, txHash: id,
        message: 'This payment was already submitted by an earlier request. Only a re-send carrying the X-SETTLE-TICKET from that request\'s answer can be credited with it. ' + OPERATOR_PATH + ' This refusal charged nothing more.' };
    // Already on chain, but this rail never submitted it (a stranger replaying a public tx, or a payment broadcast
    // elsewhere): never credited, never owed. Review 1211b I-A: when another request of this rail claimed it meanwhile,
    // that is "submitted earlier", never "not submitted here". Only this request's OWN claim is marked failed.
    const notOurs = () => {
      const cur = readPrior(store, id);
      if (!cur.ok) return uncertain('incentiv_pending_store_corrupt', Object.assign({ critical: true, detail: cur.detail }, claimed ? ids : {}));
      const mine = claimed && cur.rec && eqHex(cur.rec.ticket_sha256, sha256hex(myTicket));
      if (cur.rec && mayHaveMoved(cur.rec) && !mine) return submittedEarlier(cur.rec);
      if (mine) store.put(id, { state: 'failed', reason: 'incentiv_not_submitted_here', bind: null, ticket_sha256: null });
      return { ok: false, httpStatus: 402, error: 'payment_not_submitted_here', reason: 'incentiv_not_submitted_here', charged: 'unknown', paymentId: id, txHash: id,
        message: 'This transaction was already used on chain before this rail submitted it, so it cannot pay for this request. Sign a new payment. If you made it for this rail, write to the operator with the transaction hash.' };
    };
    // Submitted earlier by another request: only its settle ticket is credited (review 1211b I-B).
    if (pr.ok && mayHaveMoved(prior) && !boundTo(prior, ctx)) return submittedEarlier(prior);
    if (!pr.ok && expired) return uncertain('incentiv_pending_store_corrupt', Object.assign({ critical: true, detail: pr.detail }, ids));

    // The ONLY way the facilitator can report money moved without a usable success answer: resolve the true outcome.
    // Review R2-3: the facilitator's word alone never delivers here, whatever the rail recorded before (a stored
    // failed/tx_reverted included). Only an on-chain receipt of THIS tx showing the USDC transfer does.
    const resolve = async (why) => {
      if (fresh) return notOurs();   // review 1211 I-1: no earlier submission by this rail => chain state alone credits nobody
      if (!cfg.rpcUrl) { store.put(id, { state: 'unknown', reason: why }); return uncertain('incentiv_rpc_unset', Object.assign({ txHash: id }, ids)); }
      const c = await confirm(prior && prior.bundle_tx);
      if (c.state === 'confirmed') { store.put(id, Object.assign({ state: 'settled', tx: id, resolved: 'chain' }, isOp ? { bundle_tx: c.tx } : {})); return Object.assign({ ok: true, via: 'incentiv-facilitator+chain', scheme, txHash: id, payer: local.payer, amount_atomic: atomic, amount_usd: Number(atomic) / 1e6, resolved: 'chain' }, isOp ? { bundleTx: c.tx } : {}); }
      if (c.state === 'reverted') { store.put(id, { state: 'failed', reason: 'tx_reverted_on_chain' }); return refuse('tx_reverted_on_chain', 'Your transaction reverted on chain: no USDC moved (network gas was spent). Nothing was delivered.', Object.assign({ txHash: id }, ids)); }
      if (c.state === 'mismatch') { store.put(id, { state: 'disputed', reason: 'incentiv_chain_transfer_mismatch' }); return disputed('incentiv_chain_transfer_mismatch', c.detail); }
      store.put(id, { state: 'unknown', reason: why });
      return uncertain('incentiv_settle_pending_on_chain', Object.assign({ txHash: id, detail: c.state + (c.detail ? ': ' + c.detail : '') }, ids));
    };
    // Review R2-1/R2-2: the rail cannot record this attempt, and money may already have moved. Stop (no /settle) and
    // hand out an owed ticket so the payer is never told "nothing was charged" for a payment that may be on chain.
    // Review 1211c I-1: an owed ticket is a bearer credit, so it is minted only for the proven submitter of this payment:
    // the request that claimed it (claimed) or a re-send carrying its settle ticket (boundTo). Both need a readable store.
    const proven = () => claimed || (pr.ok && boundTo(prior, ctx));
    const owedStop = (why, detail) => ({ ok: false, httpStatus: 503, retryable: true, error: 'incentiv_unavailable', reason: why, critical: true, owe: proven(), submitter: proven(), charged: 'unknown', maybeBroadcast: true,
      txHash: id, paymentId: id, payer: local.payer, amount_usd: Number(atomic) / 1e6, detail,
      message: 'This rail cannot record your payment right now, and it may already be on chain, so nothing was delivered. An operator has been alerted, and this answer carries an owed ticket that re-delivers once at no extra cost.' });
    const disputed = (why, detail) => ({ ok: false, httpStatus: 503, error: 'incentiv_settle_mismatch', reason: why, critical: true, owe: proven(), submitter: proven(), charged: 'unknown', txHash: id, paymentId: id,
      payer: local.payer, amount_usd: Number(atomic) / 1e6, detail,
      message: 'The settlement answer for your payment did not match what was quoted, so nothing was delivered. Your payment may have moved: an operator has been alerted, and this answer carries an owed ticket that re-delivers once at no extra cost.' });

    // Review 1211 C-1: past its deadline the facilitator will not settle it again; the chain says what happened.
    if (expired) return await resolve('resend_after_deadline');
    if (!resuming) {
      let v;
      try { v = await httpJson('POST', cfg.facilitatorUrl + '/verify', body, t.verify, d); }
      catch (err) { return unavailable('incentiv_verify_unreachable', { detail: String(err && err.message || err).slice(0, 80) }); }
      if (v.status === 400) return refuse('facilitator_refused_request', 'The facilitator refused the request shape (' + String((v.json && v.json.error) || 'bad_request') + ').');
      if (v.status !== 200 || !v.json || typeof v.json.isValid !== 'boolean') return unavailable('incentiv_verify_bad_response', { detail: 'status ' + v.status });
      if (v.json.isValid !== true && !VERIFY_MAYBE_SETTLED.has(String(v.json.invalidReason))) {
        return refuse(String(v.json.invalidReason || 'invalid'), 'The facilitator did not accept the payment (' + String(v.json.invalidReason || 'invalid') + '). Nothing was charged.', { detail: v.json.invalidMessage });
      }
      verifyMaybeSettled = v.json.isValid !== true;
      if (verifyMaybeSettled && fresh) return notOurs();   // review 1211 I-1: used before this rail ever submitted it
    }
    const mayHaveMovedNow = mayHaveMoved(prior) || verifyMaybeSettled;

    // A corrupt store is an error state (review R2-2): never settle against it, never answer charged:false.
    // Review 1211c I-1: and never mint an owed ticket against it. Without the record nobody can prove they submitted this
    // payment (the signed tx is public), so EVERY requester, settle-ticket holders included, gets 503 retryable and nobody
    // is credited until the store is readable again. The payer's settle ticket stays valid for that re-send.
    if (!pr.ok) return uncertain('incentiv_pending_store_corrupt', { critical: true, detail: pr.detail, paymentId: id, txHash: id, message:
      'This rail cannot read its settlement records right now, so nothing was delivered and nobody is credited with this payment until they are readable again. Your payment MAY already be on chain. An operator has been alerted. Re-send the exact same payment later, with your X-SETTLE-TICKET if you hold one; it is never settled twice.' });
    // Persist BEFORE the facilitator can move money. If that fails, stop before /settle.
    const sendingRec = { state: 'sending', scheme, amount_atomic: atomic, pay_to: cfg.payTo.toLowerCase(), asset: cfg.usdc.toLowerCase(), payer: local.payer, first_at: (prior && prior.first_at) || new Date().toISOString() };
    if (fresh) {
      // Review 1211b I-A: compare-and-set. A concurrent duplicate that loses never rebinds, never calls /settle.
      const c = claimRecord(store, id, Object.assign(sendingRec, { bind: bindHash(ctx), ticket_sha256: sha256hex(myTicket) }));
      if (!c.ok) return c.rec ? submittedEarlier(c.rec) : unavailable('incentiv_settle_store_unavailable');
      claimed = true;
    } else if (!store.put(id, sendingRec)) {
      return mayHaveMovedNow ? owedStop('incentiv_settle_store_unavailable') : unavailable('incentiv_settle_store_unavailable');
    }
    let s;
    try { s = await httpJson('POST', cfg.facilitatorUrl + '/settle', body, t.settle, d); }
    catch (err) { store.put(id, { state: 'unknown', reason: 'incentiv_settle_unreachable' }); return uncertain('incentiv_settle_unreachable', Object.assign({ detail: String(err && err.message || err).slice(0, 80) }, ids)); }
    if (s.status === 400) { store.put(id, { state: 'failed', reason: 'facilitator_refused_request' }); return refuse('facilitator_refused_request'); }
    if (s.status !== 200 || !s.json || typeof s.json.success !== 'boolean') { store.put(id, { state: 'unknown', reason: 'incentiv_settle_bad_response' }); return uncertain('incentiv_settle_bad_response', Object.assign({ detail: 'status ' + s.status }, ids)); }
    if (s.json.success !== true) {
      const er = String(s.json.errorReason || 'settle_failed');
      if (er === 'already_settled') return await resolve('already_settled');
      if (RETRYABLE_SETTLE.has(er)) { store.put(id, { state: 'unknown', reason: er }); return uncertain(er, ids); }
      store.put(id, { state: 'failed', reason: er });
      if (BROADCAST_FAILURES.has(er)) return refuse(er, 'Your transaction was sent but did not complete (' + er + '). Nothing was delivered. Your USDC should not have moved; network gas may have been spent.', Object.assign({ charged: 'unknown', detail: s.json.errorMessage }, ids));
      return refuse(er, 'The payment was not settled (' + er + '). Nothing was sent and nothing was delivered.', { detail: s.json.errorMessage });
    }
    // success:true. Every field we rely on must be PRESENT and match OUR values (review I-3), and the tx hash must be the
    // payer's own signed transaction (review I-2). Anything else: money may have moved, nothing is delivered, owed.
    const j = s.json;
    const bad = (why) => { store.put(id, { state: 'disputed', reason: why, claimed_tx: String(j.transaction || '').slice(0, 66) }); return disputed(why); };
    if (!TX_HASH.test(String(j.transaction || ''))) return bad('incentiv_settle_no_tx_hash');
    if (j.network === undefined || j.network === null || j.network === '') return bad('incentiv_settle_missing_network');
    if (j.network !== NETWORK) return bad('incentiv_settle_wrong_network');
    if (j.amount === undefined || j.amount === null || j.amount === '') return bad('incentiv_settle_missing_amount');
    if (String(j.amount) !== atomic) return bad('incentiv_settle_wrong_amount');
    if (j.payer === undefined || j.payer === null || j.payer === '') return bad('incentiv_settle_missing_payer');
    if (!ADDR.test(String(j.payer))) return bad('incentiv_settle_bad_payer');
    if (!sameAddr(j.payer, local.payer)) return bad('incentiv_settle_payer_differs');
    if (isOp) {
      // A user operation's tx is the bundle that carried it, so the facilitator's answer cannot be matched to the payment by
      // hash. Deliver only once the chain shows THIS operation succeeded with the exact transfer inside it.
      const bundle = String(j.transaction).toLowerCase();
      let c = await confirm(bundle);
      if (c.state === 'not_found' || c.state === 'unreachable') c = await confirm(bundle);   // one re-read for a lagging RPC
      if (c.state === 'confirmed') {
        store.put(id, { state: 'settled', tx: id, bundle_tx: c.tx });
        return { ok: true, via: 'incentiv-facilitator+chain', scheme, txHash: id, bundleTx: c.tx, payer: local.payer, amount_atomic: atomic, amount_usd: Number(atomic) / 1e6 };
      }
      if (c.state === 'reverted') { store.put(id, { state: 'failed', reason: 'userop_reverted_on_chain', bundle_tx: c.tx }); return refuse('userop_reverted_on_chain', 'Your user operation reverted on chain: the payment did not move (gas may have been spent). Nothing was delivered.', Object.assign({ charged: 'unknown', txHash: id }, ids)); }
      if (c.state === 'mismatch') return bad('incentiv_userop_chain_mismatch');
      store.put(id, { state: 'unknown', reason: 'incentiv_userop_unconfirmed', bundle_tx: bundle });
      return uncertain('incentiv_userop_unconfirmed', Object.assign({ txHash: id, detail: c.state + (c.detail ? ': ' + c.detail : '') }, ids));
    }
    if (String(j.transaction).toLowerCase() !== id) return bad('incentiv_settle_tx_hash_mismatch');
    store.put(id, { state: 'settled', tx: id });
    return { ok: true, via: 'incentiv-facilitator', scheme, txHash: id, payer: local.payer, amount_atomic: atomic, amount_usd: Number(atomic) / 1e6 };
  } catch (err) {
    // Reached only by a bug: we cannot tell whether /settle ran, so never claim nothing was charged.
    return uncertain('incentiv_internal_error', { detail: String(err && err.message || err).slice(0, 80) });
  }
}

/**
 * The answer when the lane is not payable (disabled, misconfigured, degraded). charged:false only when the rail's own
 * record shows nothing of this payment may have reached the chain; otherwise charged:'unknown' (review R2-1/R2-3).
 * Reads the local pending store only; never touches the network.
 */
function notPayable(payment, reason, deps, env) {
  const id = paymentIdOf(payment);
  if (id) {
    const pr = readPrior((deps && deps.store) || pendingStore(env), id);
    if (!pr.ok || mayHaveMoved(pr.rec)) return uncertain(reason, { paymentId: id, txHash: id, priorState: pr.ok ? pr.rec.state : 'store_unreadable' });
  }
  return unavailable(reason);
}

/**
 * Review 1211 M-5: true when an eip155:24101 payment has a record in the pending store that says it may already be on
 * chain (or the store cannot be read). Lets the task server keep answering such a payment honestly after a rollback
 * (flag off) instead of "unknown network, nothing was charged". Local file read only; never touches the network.
 */
function hasUnresolved(payment, env) {
  if (!payment || typeof payment !== 'object' || !payment.accepted || payment.accepted.network !== NETWORK) return false;
  const id = paymentIdOf(payment);
  if (!id) return false;
  const file = pendingFile(env);
  if (!fs.existsSync(file)) return false;
  const pr = readPrior(pendingStore(env), id);
  return !pr.ok || mayHaveMoved(pr.rec);
}

// ---------------- owed-ticket adapter ----------------
/** The payer address of an Incentiv payment (recovered from the signed tx, or the smart account), lowercase, or null. */
async function payerOf(payment) {
  try {
    const p = payloadOf(payment);
    if (payment.accepted.scheme === SCHEME_USEROP) return ADDR.test(String(p.userOperation.sender)) ? String(p.userOperation.sender).toLowerCase() : null;
    return String(await decodeEoa(p.signedTransaction).recover()).toLowerCase();
  } catch (err) { return null; }
}
/**
 * The existing owed ledger (_ops_owed.cjs) keys on EIP-3009 {from, nonce}. For Incentiv we present it the same shape:
 * from = the payer, nonce = sha256 of the payload, stable across re-sends of the same payment.
 */
async function owedView(payment) {
  const from = await payerOf(payment);
  if (!from) return null;
  const nonce = '0x' + crypto.createHash('sha256').update(JSON.stringify(payloadOf(payment))).digest('hex');
  return { payload: { authorization: { from, nonce } } };
}

// ---------------- operator tools (review 1211c M-1 / M-4) ----------------
// Run on the rail host in a shell that carries the SERVICE's GENESIS402_OWED and GENESIS402_INCENTIV_PENDING values (the
// store path is derived from them); see docs/incentiv/TURN-ON.md. Neither tool credits anyone or writes the owed ledger.
const normId = (id) => (TX_HASH.test(String(id || '').trim()) ? String(id).trim().toLowerCase() : null);
/** Read-back of one pending record without its hashes (safe to print), or null. Throws StoreCorrupt when unreadable. */
function describeRecord(id, env) {
  const k = normId(id); if (!k) throw new Error('not a transaction hash');
  const r = pendingStore(env).get(k);
  if (!r) return null;
  const pick = ['state', 'reason', 'scheme', 'amount_atomic', 'pay_to', 'asset', 'payer', 'first_at', 'updated_at', 'released_at', 'tx', 'resolved'];
  const out = { id: k, file: pendingFile(env) };
  for (const f of pick) if (r[f] !== undefined) out[f] = r[f];
  if (r.amount_atomic !== undefined && /^[0-9]+$/.test(String(r.amount_atomic))) out.amount_usd = Number(r.amount_atomic) / 1e6;
  out.has_ticket = typeof r.ticket_sha256 === 'string' && r.ticket_sha256.length > 0;
  if (r.state === 'sending') out.sending_age_ms = sendingAge(r);
  return out;
}
/** Moves a stalled "sending" record (older than INCENTIV_SENDING_STALE_MS) to "unknown". Never credits. See store.release. */
function releaseStale(id, env, opts) {
  const k = normId(id); if (!k) return { ok: false, reason: 'not_a_tx_hash' };
  return pendingStore(env).release(k, config(env).sendingStaleMs, opts && opts.nowMs);
}

module.exports = {
  NETWORK, CHAIN_ID, SCHEME_EOA, SCHEME_USEROP, SCHEMES, OFFERED, DEFAULT_USDC, ENTRY_POINT, DEFAULT_FACILITATOR, LANE_KEY, MAX_TIMEOUT_SECONDS,
  DEFAULT_PAYMASTER, USEROP_EVENT_TOPIC, offeredFor, opFromWire, computeUserOpHash, paymentNonceKey, confirmUserOpOnChain,
  config, isEnabled, priceAtomic, laneStatus, acceptsFor, requirementsFor, checkLocal, settle, payerOf, owedView, markerAddress, markerDeadline,
  paymentIdOf, confirmOnChain, pendingFile, pendingStore, notPayable, bindHash, ticketOf, hasUnresolved, describeRecord, releaseStale
};

//   node _ops_incentiv.cjs show <txhash>      read-back of the pending record (no hashes printed)
//   node _ops_incentiv.cjs release <txhash>   stalled "sending" -> "unknown" (refused unless older than the bound)
if (require.main === module) {
  const [cmd, id] = process.argv.slice(2);
  try {
    if (cmd === 'show') { const r = describeRecord(id); console.log(JSON.stringify(r || { id, file: pendingFile(), found: false }, null, 1)); process.exitCode = r ? 0 : 1; }
    else if (cmd === 'release') { const r = releaseStale(id); console.log(JSON.stringify(Object.assign({ id, file: pendingFile() }, r), null, 1)); process.exitCode = r.ok ? 0 : 1; }
    else { console.error('usage: node _ops_incentiv.cjs show|release <txhash>'); process.exitCode = 2; }
  } catch (err) { console.error('ERROR ' + (err && err.message || err)); process.exitCode = 1; }
}
