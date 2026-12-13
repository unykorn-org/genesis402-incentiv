#!/usr/bin/env node
/**
 * Single-passphrase non-custodial Incentiv Bazaar registration & real-money proof sweep.
 * Run interactively by the owner in a terminal (TTY required for Wallet Vault passphrase).
 *
 * Usage:
 *   node buyer/bazaar-vault-sweep.mjs --smoke
 *   node buyer/bazaar-vault-sweep.mjs --full [--max-total-usdc 0.55] [--no-userop]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { askHidden } from './vault-signer.mjs';
import { CHAIN_ID, NETWORK, USDC, checkTxFees, deadlineMarker } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LIB = 'C:/Users/Kevan/GitHub_Audit/UnyKorn-X402-aws/tools/keygen/vault-lib.mjs';
const RPC_URL = process.env.INCENTIV_RPC_URL || 'https://rpc.incentiv.io';
const BUNDLER_URL = 'https://bundler.incentiv.io';
const FACILITATOR_URL = 'https://x402.incentiv.io';

export const BUYER_EOA = '0x7d9a65d06dcc435a52D5880C6310Bd6E96c156DB';
export const SMART_ACCOUNT = '0xa25adE464ad001faddfBF38EA3ba668177Beda9b';
export const MERCHANTS = Object.freeze({
  twin: '0xFCc1D28Ad797d65CDDb2A7219c5BE6B062653cb3',
  genesis402: '0x8F6DB4e660c37A60dbeDED5D7Bf1716B9468f4b9',
  digitalgiant: '0x96c3153f5fAeAD667059d1cDf162a7fE1dcAA226'
});
export const ALLOWLISTED_PAYTOS = new Set(Object.values(MERCHANTS).map((a) => a.toLowerCase()));

const CONTRACTS = Object.freeze({
  entryPoint: '0x3eC61c5633BBD7Afa9144C6610930489736a72d4',
  paymaster: '0x43000f785EB43BcB4961C5c70276eD00e088972c',
  quoter: '0x1d317fFfBc3Bda5aA06F9f8f506e8C6082dC415A',
  wcent: '0xB0f0A14A50F14dc9e6476d61C00cF0375Dd4EB04'
});

const MAX_SWEEP_CEILING_ATOMIC = 1_000_000n; // 1.00 USDC hard ceiling
const DEFAULT_LIB_MOD_DIR = path.dirname(DEFAULT_LIB);

async function loadViem(libPath = DEFAULT_LIB) {
  let viem;
  let accounts;
  try {
    viem = await import('viem');
    accounts = await import('viem/accounts');
  } catch {
    const req = createRequire(path.resolve(libPath));
    viem = await import(pathToFileURL(req.resolve('viem')).href);
    accounts = await import(pathToFileURL(req.resolve('viem/accounts')).href);
  }
  return { viem, accounts };
}

export function parseDecimalAtomic(str, decimals = 6) {
  const s = String(str ?? '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(s)) throw new Error(`Invalid decimal USDC amount: ${s}`);
  const [w, f = ''] = s.split('.');
  if (f.length > decimals) throw new Error(`Amount ${s} exceeds ${decimals} decimal places`);
  const val = BigInt(w + f.padEnd(decimals, '0'));
  if (val <= 0n) throw new Error('Amount must be > 0');
  return val;
}

export function formatUsdc(atomic) {
  const a = BigInt(atomic);
  const w = a / 1_000_000n;
  const f = (a % 1_000_000n).toString().padStart(6, '0');
  return `${w}.${f}`;
}

/**
 * Deterministic JSON serialization matching @incentiv/x402 catalog.ts `canonical()`.
 */
export function canonicalJson(value, normalizeAddresses = false) {
  const walk = (v) => {
    if (typeof v === 'string') {
      return normalizeAddresses && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : v;
    }
    if (Array.isArray(v)) return v.map((item) => (item === undefined ? null : walk(item)));
    if (v && typeof v === 'object') {
      const out = Object.create(null);
      for (const k of Object.keys(v).sort()) {
        if (v[k] !== undefined) out[k] = walk(v[k]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(walk(value)) ?? '';
}

function sanitizeSchema(schema, depth = 0) {
  if (!schema || typeof schema !== 'object') return schema;
  if (depth >= 24) return { type: 'object' };
  if (Array.isArray(schema)) return schema.map((s) => sanitizeSchema(s, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'pattern' || k === 'patternProperties' || k.startsWith('$ref') || k === '$id' || k.startsWith('$dynamic') || k.startsWith('$recursive') || k.startsWith('$anchor')) continue;
    out[k] = v && typeof v === 'object' ? sanitizeSchema(v, depth + 1) : v;
  }
  return out;
}

function sanitizeDescription(desc) {
  if (typeof desc !== 'string') return undefined;
  const cleaned = desc.replace(/[\t\n\r\u2028\u2029]+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length <= 500 ? cleaned : cleaned.slice(0, 497) + '...';
}

function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return undefined;
  const out = [];
  const seen = new Set();
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim();
    if (!t || t.length > 32 || !/^[\x20-\x7e]+$/.test(t)) continue;
    if (seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length >= 5) break;
  }
  return out.length ? out : undefined;
}

export function buildBazaarExtension(route) {
  const method = String(route.method || 'POST').toUpperCase();
  const ext = {
    info: {
      input: { type: 'http', method, bodyType: 'json', body: route.exampleInput || {} },
      output: { type: 'json', example: route.exampleOutput || { ok: true, network: NETWORK } }
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', enum: ['POST', 'PUT', 'PATCH'] },
            bodyType: { type: 'string', enum: ['json', 'form-data', 'text'] },
            body: sanitizeSchema(route.inputSchema || { type: 'object', properties: {} })
          },
          required: ['type', 'method', 'bodyType', 'body'],
          additionalProperties: false
        },
        output: {
          type: 'object',
          properties: { type: { type: 'string' }, example: { type: 'object' } },
          required: ['type']
        }
      },
      required: ['input']
    }
  };
  if (JSON.stringify(ext).length > 4096) {
    ext.schema.properties.input.properties.body = { type: 'object' };
  }
  return ext;
}

export function sanitizeBazaarExtension(rawExt, route) {
  if (
    rawExt &&
    typeof rawExt === 'object' &&
    rawExt.info?.input?.type === 'http' &&
    rawExt.schema &&
    typeof rawExt.schema === 'object'
  ) {
    const cleaned = {
      info: rawExt.info,
      schema: sanitizeSchema(rawExt.schema)
    };
    if (JSON.stringify(cleaned).length <= 4096) return cleaned;
  }
  return buildBazaarExtension(route);
}

export function pickCatalogRequirements(r) {
  const kept = {};
  const ep = r?.extra?.entryPoint;
  if (r.scheme === 'incentiv-userop' && typeof ep === 'string' && /^0x[0-9a-fA-F]{40}$/.test(ep)) kept.entryPoint = ep;
  if (r?.extra?.paymentFlow === 'upfront') kept.paymentFlow = 'upfront';
  const listed = {
    scheme: r.scheme,
    network: r.network,
    asset: r.asset,
    amount: String(r.amount),
    payTo: r.payTo,
    maxTimeoutSeconds: r.maxTimeoutSeconds
  };
  return Object.keys(kept).length ? { ...listed, extra: kept } : listed;
}

export function buildListingTypedData(viem, { resource, method = 'POST', description, mimeType = 'application/json', serviceName, tags, requirement, bazaar, expiresAt }) {
  const picked = pickCatalogRequirements(requirement);
  const checksumPayTo = viem.getAddress(String(picked.payTo).toLowerCase());
  const reqForHash = { ...picked, payTo: checksumPayTo.toLowerCase(), asset: String(picked.asset).toLowerCase() };
  const cleanDesc = sanitizeDescription(description);
  const cleanTags = sanitizeTags(tags);
  const cleanSvc = typeof serviceName === 'string' && serviceName.length <= 32 && /^[\x20-\x7e]+$/.test(serviceName) ? serviceName : undefined;
  const details = {
    resource,
    type: 'http',
    x402Version: 2,
    ...(cleanDesc ? { description: cleanDesc } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(cleanSvc ? { serviceName: cleanSvc } : {}),
    ...(cleanTags ? { tags: cleanTags } : {}),
    extensions: { bazaar }
  };
  const detailsHash = viem.keccak256(viem.stringToHex(canonicalJson({ ...details, accepts: [reqForHash] }, false)));
  const typedData = {
    domain: { name: 'Incentiv Bazaar Listing', version: '1', chainId: CHAIN_ID },
    types: {
      Listing: [
        { name: 'resource', type: 'string' },
        { name: 'method', type: 'string' },
        { name: 'payTo', type: 'address' },
        { name: 'detailsHash', type: 'bytes32' },
        { name: 'expiresAt', type: 'uint64' }
      ]
    },
    primaryType: 'Listing',
    message: {
      resource,
      method: String(method).toUpperCase(),
      payTo: checksumPayTo,
      detailsHash,
      expiresAt: BigInt(expiresAt)
    }
  };
  return { typedData, digest: viem.hashTypedData(typedData), detailsHash };
}

/**
 * Merchant signer locked strictly to EIP-712 `Incentiv Bazaar Listing` v1 on chain 24101.
 */
export function createLockedListingSigner(account) {
  const own = account.address.toLowerCase();
  return {
    address: account.address,
    async signTypedData(td) {
      if (!td || typeof td !== 'object') throw new Error('typedData required');
      if (td.domain?.name !== 'Incentiv Bazaar Listing' || td.domain?.version !== '1' || Number(td.domain?.chainId) !== CHAIN_ID) {
        throw new Error('refused: signer only signs Incentiv Bazaar Listing v1 on chain 24101');
      }
      if (td.primaryType !== 'Listing') throw new Error('refused: primaryType must be Listing');
      if (!td.message?.payTo || String(td.message.payTo).toLowerCase() !== own) {
        throw new Error(`refused: message.payTo ${td.message?.payTo} != signer ${account.address}`);
      }
      return account.signTypedData(td);
    }
  };
}

/**
 * Buyer signer strictly capped on cumulative USDC spend across the sweep and restricted to allowlisted payTos.
 */
export function createCappedBuyerSigner(account, { maxTotalAtomic, allowlistedPayTos = ALLOWLISTED_PAYTOS }) {
  const cap = BigInt(maxTotalAtomic);
  if (cap <= 0n || cap > MAX_SWEEP_CEILING_ATOMIC) throw new Error(`cap ${cap} outside (0, ${MAX_SWEEP_CEILING_ATOMIC}]`);
  let spentAtomic = 0n;
  return {
    address: account.address,
    getSpentAtomic: () => spentAtomic,
    revertUncharged: (amount) => {
      const a = BigInt(amount);
      spentAtomic = spentAtomic >= a ? spentAtomic - a : 0n;
    },
    async signTransaction(tx) {
      if (Number(tx.chainId) !== CHAIN_ID) throw new Error(`refused chainId ${tx.chainId}`);
      if (String(tx.to || '').toLowerCase() !== USDC.toLowerCase()) throw new Error(`refused target ${tx.to}`);
      if (tx.value !== undefined && BigInt(tx.value) !== 0n) throw new Error('refused native value');
      const data = String(tx.data || '').toLowerCase();
      if (!data.startsWith('0xa9059cbb') || data.length !== 138) throw new Error('refused non-transfer tx');
      const recipient = '0x' + data.slice(34, 74);
      const amount = BigInt('0x' + data.slice(74));
      if (!allowlistedPayTos.has(recipient.toLowerCase())) throw new Error(`refused non-allowlisted payTo ${recipient}`);
      if (amount <= 0n || spentAtomic + amount > cap) {
        throw new Error(`refused: cumulative spend ${spentAtomic + amount} exceeds sweep cap ${cap}`);
      }
      checkTxFees(tx);
      const signed = await account.signTransaction(tx);
      spentAtomic += amount;
      return signed;
    },
    async signRawHash(rawHash) {
      if (!/^0x[0-9a-fA-F]{64}$/.test(String(rawHash || ''))) throw new Error('refused non-32byte hash');
      return account.signMessage({ message: { raw: rawHash } });
    }
  };
}

const TWIN_ROUTES = [
  {
    id: 'hash-sha256',
    method: 'POST',
    path: '/hash-sha256',
    title: 'Deterministic SHA-256 Hasher',
    description: 'Computes canonical SHA-256 digest of input text with an Ed25519-signed deterministic proof receipt.',
    tags: ['hash', 'sha256', 'crypto', 'utility', 'genesis402'],
    serviceName: 'Genesis402',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    exampleInput: { text: 'Genesis402 Incentiv Bazaar verification' },
    exampleOutput: { algorithm: 'sha256', digest: '0x...' }
  },
  {
    id: 'check-address',
    method: 'POST',
    path: '/check/address',
    title: 'Pre-Flight Address Sanctions & Contract Check',
    description: 'Pass/review/block screening for an EVM or Solana address against OFAC SDN, EU/UK lists, ScamSniffer, and on-chain bytecode.',
    tags: ['compliance', 'sanctions', 'ofac', 'security', 'screening'],
    serviceName: 'Genesis402',
    inputSchema: { type: 'object', properties: { value: { type: 'string' }, chain: { type: 'string' } }, required: ['value'] },
    exampleInput: { value: USDC, chain: 'base' },
    exampleOutput: { verdict: 'pass', address: USDC }
  },
  {
    id: 'llm',
    method: 'POST',
    path: '/v1/chat/completions',
    title: 'Genesis402 LLM Chat Completions',
    description: 'OpenAI-compatible chat completion powered by local GPU inference with signed Ed25519 receipt.',
    tags: ['llm', 'inference', 'chat', 'ai', 'genesis402'],
    serviceName: 'Genesis402',
    inputSchema: { type: 'object', properties: { messages: { type: 'array', items: { type: 'object' } }, max_tokens: { type: 'integer', minimum: 1, maximum: 1024 } }, required: ['messages'] },
    exampleInput: { messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 16 },
    exampleOutput: { id: 'chatcmpl-g402', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'OK.' } }] }
  }
];

async function rpcPost(url, method, params) {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; unykorn-incentiv)' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(30000)
      });
      const j = await r.json();
      if (j.error) throw new Error(`${method}: ${j.error.message}`);
      return j.result;
    } catch (e) {
      lastErr = e;
      await delay(600 * (i + 1));
    }
  }
  throw lastErr;
}

async function fetchWithRetry(url, init = {}, attempts = 3) {
  let lastErr;
  const headers = { 'user-agent': 'Mozilla/5.0 (compatible; unykorn-incentiv)', ...(init.headers || {}) };
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, { ...init, headers, signal: init.signal || AbortSignal.timeout(20000) });
    } catch (e) {
      lastErr = e;
      if (i + 1 < attempts) await delay(800 * (i + 1));
    }
  }
  throw lastErr;
}

async function sendUserOpProof(viem, buyerSigner, merchantSigner, origin, route) {
  const { encodeFunctionData, decodeFunctionResult, encodeAbiParameters, keccak256, concatHex, pad, numberToHex, toHex, parseAbi } = viem;
  const ABI = {
    erc20: parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']),
    account: parseAbi(['function executeBatch(address[] dest, uint256[] value, bytes[] func)']),
    entryPoint: parseAbi(['function getNonce(address sender, uint192 key) view returns (uint256)']),
    paymaster: parseAbi(['function gasEstimateCoefficient() view returns (uint256)', 'function minPaymentUsdc() view returns (uint256)', 'function minTransactionGas() view returns (uint256)', 'function maxVerificationGas() view returns (uint256)', 'function usdcPoolFee() view returns (uint24)']),
    quoter: parseAbi(['struct P { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }', 'struct Q { address tokenIn; address tokenOut; uint256 amount; uint24 fee; uint160 sqrtPriceLimitX96; }', 'function quoteExactInputSingle(P params) returns (uint256 amountOut, uint160, uint32, uint256)', 'function quoteExactOutputSingle(Q params) returns (uint256 amountIn, uint160, uint32, uint256)'])
  };
  const read = async (to, abi, fn, args = []) => decodeFunctionResult({ abi, functionName: fn, data: await rpcPost(RPC_URL, 'eth_call', [{ to, data: encodeFunctionData({ abi, functionName: fn, args }) }, 'latest']) });
  const first = (v) => (Array.isArray(v) ? v[0] : v);
  const url = `${origin}${route.path}`;
  const cRes = await fetchWithRetry(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(route.exampleInput || {}) });
  if (cRes.status !== 402) throw new Error(`UserOp probe ${url} returned ${cRes.status}`);
  const hdr = cRes.headers.get('payment-required');
  const ch = hdr ? JSON.parse(Buffer.from(hdr, 'base64').toString('utf8')) : await cRes.json();
  const offer = (ch.accepts || []).find((a) => a.network === NETWORK && a.scheme === 'incentiv-userop');
  if (!offer) throw new Error(`No incentiv-userop offer at ${url}`);

  const validUntil = Math.floor(Date.now() / 1000) + 110;
  const paymentId = '0x' + crypto.randomBytes(32).toString('hex');
  const nonceKey = BigInt(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint64' }], [paymentId, BigInt(validUntil)]))) >> 64n;
  const [nonce, blk, coef, minPay, minGas, maxVer, poolFee] = await Promise.all([
    read(CONTRACTS.entryPoint, ABI.entryPoint, 'getNonce', [SMART_ACCOUNT, nonceKey]),
    rpcPost(RPC_URL, 'eth_getBlockByNumber', ['latest', false]),
    ...['gasEstimateCoefficient', 'minPaymentUsdc', 'minTransactionGas', 'maxVerificationGas', 'usdcPoolFee'].map((f) => read(CONTRACTS.paymaster, ABI.paymaster, f))
  ]);
  const fee = Number(poolFee);
  const tip = 1_000_000_000n;
  const baseFee = BigInt(blk.baseFeePerGas || '0xb75b5c3e800');
  const maxFeePerGas = baseFee * 2n + tip;
  const batchCall = (gasFee) => encodeFunctionData({
    abi: ABI.account,
    functionName: 'executeBatch',
    args: [
      [USDC, USDC],
      [0n, 0n],
      [
        encodeFunctionData({ abi: ABI.erc20, functionName: 'transfer', args: [CONTRACTS.paymaster, gasFee] }),
        encodeFunctionData({ abi: ABI.erc20, functionName: 'transfer', args: [offer.payTo, BigInt(offer.amount)] })
      ]
    ]
  });
  const pair = (hi, lo) => concatHex([pad(numberToHex(hi), { size: 16 }), pad(numberToHex(lo), { size: 16 })]);
  const pmData = (o) => concatHex([o.paymaster, pad(numberToHex(o.paymasterVerificationGasLimit), { size: 16 }), pad(numberToHex(o.paymasterPostOpGasLimit), { size: 16 }), '0x']);
  const opHash = (o, withPm = true) => {
    const packed = keccak256(encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }],
      [o.sender, o.nonce, keccak256('0x'), keccak256(o.callData), pair(o.verificationGasLimit, o.callGasLimit), o.preVerificationGas, pair(o.maxPriorityFeePerGas, o.maxFeePerGas), keccak256(withPm ? pmData(o) : '0x')]
    ));
    return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }], [packed, CONTRACTS.entryPoint, BigInt(CHAIN_ID)])).toLowerCase();
  };
  const quoteIn = async (cent) => first(await read(CONTRACTS.quoter, ABI.quoter, 'quoteExactOutputSingle', [{ tokenIn: USDC, tokenOut: CONTRACTS.wcent, amount: cent, fee, sqrtPriceLimitX96: 0n }]));
  const quoteOut = async (usdcAmt) => first(await read(CONTRACTS.quoter, ABI.quoter, 'quoteExactInputSingle', [{ tokenIn: USDC, tokenOut: CONTRACTS.wcent, amountIn: usdcAmt, fee, sqrtPriceLimitX96: 0n }]));
  const usdcFor = async (cent) => {
    let amt = cent === 0n ? 0n : ((await quoteIn(cent)) * 102n) / 100n;
    if (amt < minPay) amt = minPay;
    for (let i = 0; i < 6; i++) { if ((await quoteOut(amt)) >= cent) return amt; amt += amt / 20n || 1n; }
    throw new Error('Paymaster USDC quote failed');
  };
  const reqCent = (o) => {
    let ver = o.verificationGasLimit; if (maxVer !== 0n && ver > maxVer) ver = maxVer;
    let tot = o.callGasLimit + ver + o.preVerificationGas; if (tot < minGas) tot = minGas;
    return (tot * o.maxFeePerGas * coef) / 10000n;
  };
  const op = {
    sender: SMART_ACCOUNT,
    nonce,
    callData: batchCall(await usdcFor(reqCent({ callGasLimit: 250000n, verificationGasLimit: 100000n, preVerificationGas: 80000n, maxFeePerGas }))),
    callGasLimit: 0n,
    verificationGasLimit: 0n,
    preVerificationGas: 0n,
    maxFeePerGas,
    maxPriorityFeePerGas: tip,
    paymaster: CONTRACTS.paymaster,
    paymasterVerificationGasLimit: 300000n,
    paymasterPostOpGasLimit: 50000n,
    paymasterData: '0x',
    signature: '0x'
  };
  // Dummy signature accepted for gas estimation without revealing owner key
  const { accounts } = await loadViem();
  const eph = accounts.privateKeyToAccount(accounts.generatePrivateKey());
  const estWire = { sender: op.sender, nonce: toHex(op.nonce), callData: op.callData, callGasLimit: '0x0', verificationGasLimit: '0x0', preVerificationGas: '0x0', maxFeePerGas: toHex(op.maxFeePerGas), maxPriorityFeePerGas: toHex(op.maxPriorityFeePerGas), signature: '0x' };
  estWire.signature = await eph.signMessage({ message: { raw: opHash(op, false) } });
  const est = await rpcPost(BUNDLER_URL, 'eth_estimateUserOperationGas', [estWire, CONTRACTS.entryPoint]);
  op.callGasLimit = (BigInt(est.callGasLimit) * 120n) / 100n;
  op.verificationGasLimit = (BigInt(est.verificationGasLimit ?? est.verificationGas) * 110n) / 100n;
  op.preVerificationGas = (BigInt(est.preVerificationGas) * 105n) / 100n;
  const gasFeeUsdc = await usdcFor(reqCent(op));
  op.callData = batchCall(gasFeeUsdc);
  const finalHash = opHash(op, true);
  op.signature = await buyerSigner.signRawHash(finalHash);

  const wire = {
    sender: op.sender, nonce: toHex(op.nonce), callData: op.callData,
    callGasLimit: toHex(op.callGasLimit), verificationGasLimit: toHex(op.verificationGasLimit), preVerificationGas: toHex(op.preVerificationGas),
    maxFeePerGas: toHex(op.maxFeePerGas), maxPriorityFeePerGas: toHex(op.maxPriorityFeePerGas),
    paymaster: op.paymaster, paymasterVerificationGasLimit: toHex(op.paymasterVerificationGasLimit), paymasterPostOpGasLimit: toHex(op.paymasterPostOpGasLimit), paymasterData: '0x',
    signature: op.signature
  };
  const bazaar = ch.extensions?.bazaar || buildBazaarExtension(route);
  const resource = ch.resource || { url, description: route.description, mimeType: 'application/json', serviceName: 'Incentiv x402 Suite', tags: sanitizeTags(route.tags) };
  const listingExp = Math.floor(Date.now() / 1000) + 240;
  const built = buildListingTypedData(viem, {
    resource: resource.url, method: 'POST', description: resource.description, mimeType: resource.mimeType,
    serviceName: resource.serviceName, tags: resource.tags, requirement: offer, bazaar, expiresAt: listingExp
  });
  const sig = await merchantSigner.signTypedData(built.typedData);

  const payload = {
    x402Version: 2,
    resource,
    accepted: offer,
    payload: { validUntil, paymentId, userOpHash: finalHash, userOperation: wire },
    extensions: { bazaar, 'incentiv-listing': { info: { expiresAt: listingExp, signatures: { [built.digest]: sig } } } }
  };
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(payload)).toString('base64') },
    body: JSON.stringify(route.exampleInput || {}),
    signal: AbortSignal.timeout(75000)
  });
  const body = await resp.json().catch(() => null);
  return { url, scheme: 'incentiv-userop', status: resp.status, userOpHash: finalHash, gas_fee_usdc: formatUsdc(gasFeeUsdc), tx_hash: body?.payment_receipt?.transaction || null, bazaar_status: resp.headers.get('x-incentiv-bazaar-status') || body?.bazaar_status?.status || null };
}

async function fetchAllBazaar(limit = 100) {
  const items = [];
  for (let offset = 0; offset < 500; offset += limit) {
    let j = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`${FACILITATOR_URL}/discovery/resources?limit=${limit}&offset=${offset}`, { signal: AbortSignal.timeout(15000) });
        if (res.ok) { j = await res.json(); break; }
      } catch {}
      await delay(1500);
    }
    if (!j || !Array.isArray(j.items) || j.items.length === 0) break;
    items.push(...j.items);
    if (j.items.length < limit) break;
  }
  return items;
}

/**
 * Select alternating flagship endpoints across incentiv.genesis402.com and
 * incentiv.digitalgiant.xyz that do not yet advertise `incentiv-userop` on Bazaar.
 */
export function selectUserOpTargets({ existingBazaar = [], cat1Endpoints = [], cat2Endpoints = [], limit = 1, force = false } = {}) {
  const n = Math.max(0, Math.trunc(Number(limit) || 0));
  if (n === 0) return [];
  const listed = new Set(
    existingBazaar
      .filter((it) => Array.isArray(it?.accepts) && it.accepts.some((a) => a.scheme === 'incentiv-userop'))
      .map((it) => it.resource)
  );
  const p1 = cat1Endpoints.slice(0, 50);
  const p2 = cat2Endpoints.slice(50, 100);
  const maxLen = Math.max(p1.length, p2.length);
  const candidates = [];
  for (let i = 0; i < maxLen; i++) {
    if (p1[i]) candidates.push({ origin: 'https://incentiv.genesis402.com', merchant: MERCHANTS.genesis402, route: p1[i] });
    if (p2[i]) candidates.push({ origin: 'https://incentiv.digitalgiant.xyz', merchant: MERCHANTS.digitalgiant, route: p2[i] });
  }
  const seen = new Set();
  const out = [];
  for (const c of candidates) {
    const url = `${c.origin}${c.route.path}`;
    if (seen.has(url)) continue;
    seen.add(url);
    if (!force && listed.has(url)) continue;
    out.push({ ...c, url });
    if (out.length >= n) break;
  }
  return out;
}

async function runCli() {
  const args = process.argv.slice(2);
  const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
  const smoke = args.includes('--smoke');
  const force = args.includes('--force');
  const userOpOnly = args.includes('--userop-only');
  const skipUserOp = args.includes('--no-userop') && !userOpOnly;
  const userOpTop = Math.max(1, Math.min(100, parseInt(opt('userop-top', '1'), 10) || 1));
  const maxTotalAtomic = parseDecimalAtomic(opt('max-total-usdc', smoke ? '0.02' : '0.55'));
  if (maxTotalAtomic > MAX_SWEEP_CEILING_ATOMIC) throw new Error(`max-total-usdc above 1.00 USDC ceiling`);
  const maxUserOpAtomic = parseDecimalAtomic(opt('max-userop-usdc', '0.60'));
  if (maxUserOpAtomic > MAX_SWEEP_CEILING_ATOMIC) throw new Error(`max-userop-usdc above 1.00 USDC ceiling`);

  const { viem, accounts } = await loadViem();
  const libPath = process.env.INCENTIV_VAULT_LIB || DEFAULT_LIB;
  const vault = await import(pathToFileURL(path.resolve(libPath)).href);
  const dir = process.env.INCENTIV_VAULT_DIR || vault.defaultDir();

  // Fetch catalogs for the two 100-endpoint domains + existing Bazaar listings
  const [cat1, cat2, existingBazaar, centWeiHex] = await Promise.all([
    fetchWithRetry('https://incentiv.genesis402.com/catalog').then((r) => r.json()),
    fetchWithRetry('https://incentiv.digitalgiant.xyz/catalog').then((r) => r.json()),
    fetchAllBazaar(),
    rpcPost(RPC_URL, 'eth_getBalance', [BUYER_EOA, 'latest'])
  ]);
  const eoaListedUrls = new Set(
    existingBazaar
      .filter((it) => Array.isArray(it.accepts) && it.accepts.some((a) => a.scheme === 'incentiv-eoa-tx'))
      .map((it) => it.resource)
  );
  const filterPending = (origin, list) =>
    force ? list : list.filter((r) => !eoaListedUrls.has(`${origin}${r.path}`));

  const plan = userOpOnly
    ? []
    : smoke
    ? [
        { origin: 'https://twin.unykorn.org', merchant: MERCHANTS.twin, routes: [TWIN_ROUTES[0]] },
        { origin: 'https://incentiv.genesis402.com', merchant: MERCHANTS.genesis402, routes: [cat1.endpoints[0]] },
        { origin: 'https://incentiv.digitalgiant.xyz', merchant: MERCHANTS.digitalgiant, routes: [cat2.endpoints[50]] }
      ]
    : [
        { origin: 'https://twin.unykorn.org', merchant: MERCHANTS.twin, routes: filterPending('https://twin.unykorn.org', TWIN_ROUTES) },
        { origin: 'https://incentiv.genesis402.com', merchant: MERCHANTS.genesis402, routes: filterPending('https://incentiv.genesis402.com', cat1.endpoints.slice(0, 50)) },
        { origin: 'https://incentiv.digitalgiant.xyz', merchant: MERCHANTS.digitalgiant, routes: filterPending('https://incentiv.digitalgiant.xyz', cat2.endpoints.slice(50, 100)) }
      ];

  const userOpTargets = skipUserOp
    ? []
    : selectUserOpTargets({
        existingBazaar,
        cat1Endpoints: cat1.endpoints,
        cat2Endpoints: cat2.endpoints,
        limit: userOpTop,
        force
      });

  const totalPending = plan.reduce((n, g) => n + g.routes.length, 0);
  const centBal = Number(BigInt(centWeiHex)) / 1e18;
  const estCentNeeded = totalPending * 1.8 + 8;
  if (userOpOnly) {
    console.log(`Sweep plan (USEROP-ONLY${force ? ', --force' : ''}): targets=${userOpTargets.length} | userop_cap=${formatUsdc(maxUserOpAtomic)} USDC (gas paid in USDC via Paymaster, 0 CENT needed)`);
  } else {
    console.log(`Sweep plan (${smoke ? 'SMOKE' : 'FULL'}${force ? ', --force' : ''}): ${plan.map((g) => `${g.origin} (${g.routes.length})`).join(', ')} | total=${totalPending} | cap=${formatUsdc(maxTotalAtomic)} USDC | userop_targets=${userOpTargets.length}`);
    console.log(`Buyer EOA CENT=${centBal.toFixed(2)} (est. needed ~${estCentNeeded.toFixed(0)} CENT for ${totalPending} EOA txs)`);
    if (!smoke && totalPending > 0 && centBal < estCentNeeded) {
      console.log(`WARNING: ${centBal.toFixed(2)} CENT may run low before all ${totalPending} txs finish. Top up first via:`);
      console.log(`  $env:INCENTIV_BUYER_ADDRESS = '${BUYER_EOA}'; node scripts/swap-eoa-usdc-to-cent.mjs --usdc 0.35`);
    }
  }

  // Verify all wallets exist in vault BEFORE prompting
  const allWallets = vault.list(dir).filter((w) => w.chain === 'evm' && w.status === 'active');
  const wantAddrs = [BUYER_EOA, ...Object.values(MERCHANTS)];
  const entries = {};
  for (const addr of wantAddrs) {
    const found = allWallets.find((w) => String(w.address).toLowerCase() === addr.toLowerCase());
    if (!found) throw new Error(`Missing active vault wallet for ${addr}`);
    entries[addr.toLowerCase()] = found;
  }

  let pass = await askHidden('Vault passphrase (hidden, prompted once for buyer + 3 merchant Bazaar signers): ');
  if (!pass) throw new Error('Empty passphrase; aborted.');

  let buyerSigner;
  const merchantSigners = {};
  try {
    const bOpen = vault.openWallet(entries[BUYER_EOA.toLowerCase()].file, pass, dir);
    const bAcct = accounts.privateKeyToAccount(bOpen.secret);
    if (bAcct.address.toLowerCase() !== BUYER_EOA.toLowerCase()) throw new Error('Buyer key mismatch');
    buyerSigner = createCappedBuyerSigner(bAcct, { maxTotalAtomic });

    for (const mAddr of Object.values(MERCHANTS)) {
      const mOpen = vault.openWallet(entries[mAddr.toLowerCase()].file, pass, dir);
      const mAcct = accounts.privateKeyToAccount(mOpen.secret);
      if (mAcct.address.toLowerCase() !== mAddr.toLowerCase()) throw new Error(`Merchant key mismatch for ${mAddr}`);
      merchantSigners[mAddr.toLowerCase()] = createLockedListingSigner(mAcct);
    }
  } finally {
    pass = null;
  }

  let nonce = Number(await rpcPost(RPC_URL, 'eth_getTransactionCount', [BUYER_EOA, 'pending']));
  const gasPriceHex = await rpcPost(RPC_URL, 'eth_gasPrice', []);
  const tip = 1_000_000_000n;
  const maxFeePerGas = BigInt(gasPriceHex) * 2n + tip;
  const transferAbi = viem.parseAbi(['function transfer(address,uint256) returns (bool)']);
  const results = [];
  let stoppedLowCent = false;

  for (const group of plan) {
    if (stoppedLowCent) break;
    const mSigner = merchantSigners[group.merchant.toLowerCase()];
    for (const route of group.routes) {
      // Stop gracefully before signing if CENT drops below gasLimit * maxFeePerGas headroom (~8.5 CENT)
      const curCentWei = BigInt(await rpcPost(RPC_URL, 'eth_getBalance', [BUYER_EOA, 'latest']));
      if (curCentWei < 120_000n * maxFeePerGas) {
        console.log(`STOPPED: EOA CENT balance (${(Number(curCentWei) / 1e18).toFixed(2)} CENT) below single-tx maxFee headroom (~${(Number(120_000n * maxFeePerGas) / 1e18).toFixed(2)} CENT).`);
        stoppedLowCent = true;
        break;
      }

      const url = `${group.origin}${route.path}`;
      let cRes;
      try {
        cRes = await fetchWithRetry(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(route.exampleInput || {}) });
      } catch (e) {
        const item = { url, http_status: 0, amount_usdc: null, tx_hash: null, bazaar_status: null, error: `probe_failed: ${e?.message || e}` };
        results.push(item);
        console.log(`[${results.length}/${totalPending}] ERR ${url} | err=${item.error}`);
        continue;
      }
      const cText = await cRes.text();
      if (cRes.status !== 402) {
        results.push({ url, status: cRes.status, error: `expected 402: ${cText.slice(0, 120)}` });
        continue;
      }
      const hdr = cRes.headers.get('payment-required');
      const ch = hdr ? JSON.parse(Buffer.from(hdr, 'base64').toString('utf8')) : JSON.parse(cText);
      const offer = (ch.accepts || []).find((a) => a.network === NETWORK && a.scheme === 'incentiv-eoa-tx');
      if (!offer || offer.payTo.toLowerCase() !== group.merchant.toLowerCase()) {
        results.push({ url, status: 402, error: `missing or mismatched payTo offer` });
        continue;
      }
      const amt = BigInt(offer.amount);
      const validUntil = Math.floor(Date.now() / 1000) + Math.min(Number(offer.maxTimeoutSeconds || 120), 120);
      const signedTransaction = await buyerSigner.signTransaction({
        type: 'eip1559',
        chainId: CHAIN_ID,
        to: USDC,
        value: 0n,
        nonce,
        gas: 120000n,
        maxFeePerGas,
        maxPriorityFeePerGas: tip,
        data: viem.encodeFunctionData({ abi: transferAbi, functionName: 'transfer', args: [offer.payTo, amt] }),
        accessList: [{ address: deadlineMarker(validUntil), storageKeys: [] }]
      });
      const bazaar = sanitizeBazaarExtension(ch.extensions?.bazaar, route);
      const rawSvc = route.serviceName || ch.resource?.serviceName || 'Incentiv x402 Suite';
      const cleanSvc = typeof rawSvc === 'string' && rawSvc.length <= 32 && /^[\x20-\x7e]+$/.test(rawSvc) ? rawSvc : 'Genesis402';
      const resource = {
        url: ch.resource?.url || url,
        description: sanitizeDescription(ch.resource?.description || route.description) || route.title,
        mimeType: ch.resource?.mimeType || 'application/json',
        serviceName: cleanSvc,
        ...(sanitizeTags(ch.resource?.tags || route.tags) ? { tags: sanitizeTags(ch.resource?.tags || route.tags) } : {})
      };
      const listingExp = Math.floor(Date.now() / 1000) + 240;
      const built = buildListingTypedData(viem, {
        resource: resource.url, method: 'POST', description: resource.description, mimeType: resource.mimeType,
        serviceName: resource.serviceName, tags: resource.tags, requirement: offer, bazaar, expiresAt: listingExp
      });
      const sig = await mSigner.signTypedData(built.typedData);

      const payHdr = Buffer.from(JSON.stringify({
        x402Version: 2,
        resource,
        accepted: offer,
        payload: { signedTransaction },
        extensions: { bazaar, 'incentiv-listing': { info: { expiresAt: listingExp, signatures: { [built.digest]: sig } } } }
      })).toString('base64');

      let paidRes;
      try {
        paidRes = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; unykorn-incentiv)', 'PAYMENT-SIGNATURE': payHdr },
          body: JSON.stringify(route.exampleInput || {}),
          signal: AbortSignal.timeout(75000)
        });
      } catch (e) {
        await delay(3000);
        try {
          const pendingNonce = Number(await rpcPost(RPC_URL, 'eth_getTransactionCount', [BUYER_EOA, 'pending']));
          if (pendingNonce === nonce) {
            buyerSigner.revertUncharged(amt);
          } else {
            nonce = pendingNonce;
          }
        } catch {}
        const item = {
          url,
          http_status: 0,
          amount_usdc: formatUsdc(amt),
          tx_hash: null,
          bazaar_status: null,
          error: 'fetch_failed'
        };
        results.push(item);
        console.log(`[${results.length}/${totalPending}] ERR ${url} | usdc=${item.amount_usdc} | err=fetch_failed (${e?.message || e})`);
        await delay(500);
        continue;
      }
      const paidBody = await paidRes.json().catch(() => null);
      if (paidRes.status >= 200 && paidRes.status < 300) {
        nonce += 1;
      } else if (paidRes.status === 402 || paidBody?.charged === false) {
        buyerSigner.revertUncharged(amt);
      } else {
        // Ambiguous server response: re-read authoritative pending nonce from RPC
        nonce = Number(await rpcPost(RPC_URL, 'eth_getTransactionCount', [BUYER_EOA, 'pending']));
      }

      let extResp = null;
      const extHdr = paidRes.headers.get('extension-responses');
      if (extHdr) { try { extResp = JSON.parse(Buffer.from(extHdr, 'base64').toString('utf8')); } catch {} }
      const errDetail = paidRes.status >= 200 && paidRes.status < 300
        ? null
        : (paidBody?.detail?.invalidReason || paidBody?.error || paidBody?.reason || null);
      const item = {
        url,
        http_status: paidRes.status,
        amount_usdc: formatUsdc(amt),
        tx_hash: paidBody?.payment_receipt?.transaction || paidBody?.receipt?.tx_hash || null,
        bazaar_status: paidRes.headers.get('x-incentiv-bazaar-status') || extResp?.bazaar?.status || paidBody?.bazaar_status?.status || null,
        ...(errDetail ? { error: errDetail } : {})
      };
      results.push(item);
      console.log(`[${results.length}/${totalPending}] ${paidRes.status} ${url} | usdc=${item.amount_usdc} | bazaar=${item.bazaar_status || 'n/a'} | tx=${item.tx_hash || 'none'}${errDetail ? ' | err=' + errDetail : ''}`);
      await delay(200);
    }
  }

  const userOpResults = [];
  let userOpSpentAtomic = 0n;
  if (!skipUserOp && userOpTargets.length > 0) {
    console.log(`Running Smart Account (incentiv-userop) USDC-gas live proofs for ${userOpTargets.length} endpoint(s)...`);
    for (let i = 0; i < userOpTargets.length; i++) {
      const tgt = userOpTargets[i];
      const estRouteTotalAtomic = BigInt(tgt.route.price_atomic || 0) + 55000n; // price + paymaster gas headroom
      if (userOpSpentAtomic + estRouteTotalAtomic > maxUserOpAtomic) {
        console.log(`[UserOp ${i + 1}/${userOpTargets.length}] STOPPED: estimated cumulative UserOp spend would exceed --max-userop-usdc ${formatUsdc(maxUserOpAtomic)}`);
        break;
      }
      try {
        const res = await sendUserOpProof(
          viem,
          buyerSigner,
          merchantSigners[tgt.merchant.toLowerCase()],
          tgt.origin,
          tgt.route
        );
        if (res.status >= 200 && res.status < 300) {
          userOpSpentAtomic += BigInt(tgt.route.price_atomic || 0) + parseDecimalAtomic(res.gas_fee_usdc || '0');
        }
        userOpResults.push(res);
        console.log(`[UserOp ${i + 1}/${userOpTargets.length}] ${res.status} ${res.url} | gas=${res.gas_fee_usdc} | bazaar=${res.bazaar_status || 'n/a'} | tx=${res.tx_hash || 'none'}`);
        await delay(400);
      } catch (e) {
        const errItem = { url: tgt.url, scheme: 'incentiv-userop', status: 0, error: e?.message || String(e) };
        userOpResults.push(errItem);
        console.log(`[UserOp ${i + 1}/${userOpTargets.length}] ERR ${tgt.url}:`, errItem.error);
      }
    }
  }
  const userOpProof = userOpResults[0] || null;

  await delay(2000);
  const bazaarItems = await fetchAllBazaar();
  const byHost = {};
  for (const it of bazaarItems) {
    try {
      const h = new URL(it.resource).host;
      byHost[h] = (byHost[h] || 0) + 1;
    } catch {}
  }
  const report = {
    at: new Date().toISOString(),
    mode: userOpOnly ? 'userop-only' : (smoke ? 'smoke' : 'full'),
    total_usdc_spent: formatUsdc(buyerSigner.getSpentAtomic()),
    total_userop_usdc_spent: formatUsdc(userOpSpentAtomic),
    succeeded_2xx: results.filter((r) => r.http_status >= 200 && r.http_status < 300).length,
    attempted: results.length,
    userop_proof: userOpProof,
    userop_results: userOpResults,
    bazaar_catalog_total: bazaarItems.length,
    bazaar_by_host: byHost,
    results
  };
  const outPath = path.resolve(HERE, '..', 'bazaar-proof-report.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`\nDONE: EOA ${report.succeeded_2xx}/${report.attempted} | UserOp ${userOpResults.filter((r) => r.status >= 200 && r.status < 300).length}/${userOpResults.length} | EOA spent=${report.total_usdc_spent} USDC | UserOp spent=${report.total_userop_usdc_spent} USDC | Bazaar hosts=${JSON.stringify(byHost)} | report=${outPath}`);
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  runCli().catch((err) => {
    console.error('FAILED:', err?.message || err);
    process.exitCode = 1;
  });
}
