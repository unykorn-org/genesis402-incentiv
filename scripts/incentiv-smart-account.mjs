#!/usr/bin/env node
// Incentiv smart account, run by the OWNER in a Terminal tab. NOT run by any session.
//   swap  Swap a small amount of the smart account's USDC into native CENT, delivered to the owner's plain wallet,
//         in ONE ERC-4337 operation whose gas is paid in USDC through Incentiv's paymaster (no CENT needed to start).
//
//   $env:INCENTIV_BUYER_ADDRESS = '0x7d9a65d06dcc435a52D5880C6310Bd6E96c156DB'
//   node scripts/incentiv-smart-account.mjs swap --usdc 0.10 [--dry-run]
//
// The operation is built here, simulated by Incentiv's bundler (eth_estimateUserOperationGas) and shown with every
// number before anything is signed. --dry-run stops after the simulation: no passphrase, nothing signed or sent.
// Caps (compiled, not flags): swap at most 0.25 USDC, paymaster gas fee at most 0.25 USDC, minimum CENT out = 97% of
// the live quote. The vault opens once at a hidden prompt and signs exactly the one hash shown (EIP-191, raw).
// User-operation building follows @incentiv/x402 0.2.1 (MIT, Copyright (c) 2026 Incentiv).
import readline from 'node:readline';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const RPC = process.env.INCENTIV_RPC_URL || 'https://rpc.incentiv.io';
const BUNDLER = 'https://bundler.incentiv.io';
const CHAIN_ID = 24101;
const C = {
  entryPoint: '0x3eC61c5633BBD7Afa9144C6610930489736a72d4',
  factory: '0xfED842F3C1d054361A840AE863C0b72db5CB2a32',
  paymaster: '0x43000f785EB43BcB4961C5c70276eD00e088972c',
  quoter: '0x1d317fFfBc3Bda5aA06F9f8f506e8C6082dC415A',
  router: '0x4a66A8bA9704DD06fE52A027f2B16a3F5D11B048',   // Uniswap v3 SwapRouter (exactInputSingle with deadline, unwrapWETH9, multicall)
  wcent: '0xB0f0A14A50F14dc9e6476d61C00cF0375Dd4EB04',
  usdc: '0x16e43840d8D79896A389a3De85aB0B0210C05685'
};
const SWAP_CAP = 250_000n, FEE_CAP = 250_000n;   // 0.25 USDC each
const UA = 'Mozilla/5.0 (compatible; unykorn-incentiv)';
const stop = (m) => { console.error('\nSTOPPED: ' + m + '\nNothing was signed or sent.'); process.exit(2); };

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i > -1 ? argv[i + 1] : d; };
const dryRun = argv.includes('--dry-run');
if (cmd !== 'swap') stop('usage: node scripts/incentiv-smart-account.mjs swap --usdc 0.10 [--dry-run]');
const OWNER = String(process.env.INCENTIV_BUYER_ADDRESS || '');
if (!/^0x[0-9a-fA-F]{40}$/.test(OWNER)) stop('set INCENTIV_BUYER_ADDRESS to the vault wallet that owns the smart account (public address only)');
const usdcStr = opt('usdc', '0.10');
if (!/^\d+(\.\d{1,6})?$/.test(usdcStr)) stop('--usdc must be a plain amount like 0.10');
const amountIn = BigInt(Math.round(Number(usdcStr) * 1e6));
if (amountIn <= 0n || amountIn > SWAP_CAP) stop(`swap amount must be above 0 and at most ${Number(SWAP_CAP) / 1e6} USDC`);

const libPath = process.env.INCENTIV_VAULT_LIB || 'C:/Users/Kevan/GitHub_Audit/UnyKorn-X402-aws/tools/keygen/vault-lib.mjs';
let viem;
try { viem = await import('viem'); } catch { viem = await import(pathToFileURL(createRequire(path.resolve(libPath)).resolve('viem')).href); }
const { parseAbi, encodeFunctionData, decodeFunctionResult, encodeAbiParameters, keccak256, concatHex, pad, numberToHex, toHex, getAddress } = viem;
let accounts;
try { accounts = await import('viem/accounts'); } catch { accounts = await import(pathToFileURL(createRequire(path.resolve(libPath)).resolve('viem/accounts')).href); }

const ABI = {
  erc20: parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)', 'function approve(address,uint256) returns (bool)']),
  factory: parseAbi(['function getAddress(address owner, bytes32[2] publicKey, uint256 salt) view returns (address)', 'function createAccount(address owner, bytes32[2] publicKey, uint256 salt) returns (address)']),
  account: parseAbi(['function executeBatch(address[] dest, uint256[] value, bytes[] func)']),
  entryPoint: parseAbi(['function getNonce(address sender, uint192 key) view returns (uint256)']),
  paymaster: parseAbi(['function gasEstimateCoefficient() view returns (uint256)', 'function usdcToken() view returns (address)', 'function usdcPoolFee() view returns (uint24)', 'function minPaymentUsdc() view returns (uint256)', 'function minTransactionGas() view returns (uint256)', 'function maxVerificationGas() view returns (uint256)']),
  quoter: parseAbi(['struct P { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }', 'struct Q { address tokenIn; address tokenOut; uint256 amount; uint24 fee; uint160 sqrtPriceLimitX96; }', 'function quoteExactInputSingle(P params) returns (uint256 amountOut, uint160, uint32, uint256)', 'function quoteExactOutputSingle(Q params) returns (uint256 amountIn, uint160, uint32, uint256)']),
  router: parseAbi(['struct S { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }', 'function exactInputSingle(S params) payable returns (uint256)', 'function unwrapWETH9(uint256 amountMinimum, address recipient) payable', 'function multicall(bytes[] data) payable returns (bytes[])'])
};
const ZERO32 = '0x' + '0'.repeat(64);

async function rpcTo(url, method, params) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30000) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}${j.error.data ? ' ' + JSON.stringify(j.error.data) : ''}`);
  return j.result;
}
const rpc = (m, p) => rpcTo(RPC, m, p);
const read = async (to, abi, fn, args = []) => decodeFunctionResult({ abi, functionName: fn, data: await rpc('eth_call', [{ to, data: encodeFunctionData({ abi, functionName: fn, args }) }, 'latest']) });
const first = (v) => (Array.isArray(v) ? v[0] : v);
const fmtU = (a) => (Number(a) / 1e6).toFixed(6);
const fmtC = (a) => (Number(a) / 1e18).toFixed(6);

// ---- user operation helpers (EntryPoint v0.7) ----
const pair = (hi, lo) => concatHex([pad(numberToHex(hi), { size: 16 }), pad(numberToHex(lo), { size: 16 })]);
const initCode = (op) => (op.factory ? concatHex([op.factory, op.factoryData]) : '0x');
const pmData = (op) => (op.paymaster ? concatHex([op.paymaster, pad(numberToHex(op.paymasterVerificationGasLimit), { size: 16 }), pad(numberToHex(op.paymasterPostOpGasLimit), { size: 16 }), op.paymasterData]) : '0x');
function opHash(op) {
  const packed = keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }],
    [op.sender, op.nonce, keccak256(initCode(op)), keccak256(op.callData), pair(op.verificationGasLimit, op.callGasLimit), op.preVerificationGas, pair(op.maxPriorityFeePerGas, op.maxFeePerGas), keccak256(pmData(op))]));
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }], [packed, C.entryPoint, BigInt(CHAIN_ID)]));
}
function toWire(op, withPaymaster = true) {
  const w = { sender: op.sender, nonce: toHex(op.nonce), callData: op.callData, callGasLimit: toHex(op.callGasLimit), verificationGasLimit: toHex(op.verificationGasLimit), preVerificationGas: toHex(op.preVerificationGas), maxFeePerGas: toHex(op.maxFeePerGas), maxPriorityFeePerGas: toHex(op.maxPriorityFeePerGas), signature: op.signature };
  if (op.factory) { w.factory = op.factory; w.factoryData = op.factoryData; }
  if (withPaymaster && op.paymaster) { w.paymaster = op.paymaster; w.paymasterVerificationGasLimit = toHex(op.paymasterVerificationGasLimit); w.paymasterPostOpGasLimit = toHex(op.paymasterPostOpGasLimit); w.paymasterData = op.paymasterData; }
  return w;
}
const call = (to, data, value = 0n) => ({ to, value, data });
const batch = (calls) => encodeFunctionData({ abi: ABI.account, functionName: 'executeBatch', args: [calls.map((c) => c.to), calls.map((c) => c.value), calls.map((c) => c.data)] });

// ================= read-only preflight =================
const chain = parseInt(await rpc('eth_chainId', []), 16);
if (chain !== CHAIN_ID) stop(`RPC reports chain ${chain}, expected ${CHAIN_ID}`);
const SA = getAddress(await read(C.factory, ABI.factory, 'getAddress', [OWNER, [ZERO32, ZERO32], 0n]));
const code = await rpc('eth_getCode', [SA, 'latest']);
const deployed = !!code && code !== '0x';
const [saUsdc, ownerCentBefore] = await Promise.all([read(C.usdc, ABI.erc20, 'balanceOf', [SA]), rpc('eth_getBalance', [OWNER, 'latest']).then(BigInt)]);
const [coef, pmUsdc, poolFee, minPay, minGas, maxVer] = await Promise.all(['gasEstimateCoefficient', 'usdcToken', 'usdcPoolFee', 'minPaymentUsdc', 'minTransactionGas', 'maxVerificationGas'].map((f) => read(C.paymaster, ABI.paymaster, f)));
if (getAddress(pmUsdc) !== getAddress(C.usdc)) stop('the paymaster does not take this USDC');
const fee = Number(poolFee);
const quoteOut = async (inAmt) => first(await read(C.quoter, ABI.quoter, 'quoteExactInputSingle', [{ tokenIn: C.usdc, tokenOut: C.wcent, amountIn: inAmt, fee, sqrtPriceLimitX96: 0n }]));
const quoteIn = async (outAmt) => first(await read(C.quoter, ABI.quoter, 'quoteExactOutputSingle', [{ tokenIn: C.usdc, tokenOut: C.wcent, amount: outAmt, fee, sqrtPriceLimitX96: 0n }]));
const wcentOut = await quoteOut(amountIn);
const minOut = (wcentOut * 97n) / 100n;
console.log(`Incentiv smart account ${SA}  owner ${OWNER}  ${deployed ? 'deployed' : 'NOT deployed yet (this operation deploys it)'}`);
console.log(`Smart account USDC ${fmtU(saUsdc)}   owner wallet CENT ${fmtC(ownerCentBefore)}`);
console.log(`Quote: ${fmtU(amountIn)} USDC -> ${fmtC(wcentOut)} CENT (pool fee ${fee / 10000}%), minimum accepted ${fmtC(minOut)} CENT`);

const blk = await rpc('eth_getBlockByNumber', ['latest', false]);
const base = BigInt(blk.baseFeePerGas || '0xb75b5c3e800');
const tip = 1_000_000_000n;
const maxFeePerGas = base * 2n + tip;
const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
const swapCalls = [
  call(C.usdc, encodeFunctionData({ abi: ABI.erc20, functionName: 'approve', args: [C.router, amountIn] })),
  call(C.router, encodeFunctionData({ abi: ABI.router, functionName: 'multicall', args: [[
    encodeFunctionData({ abi: ABI.router, functionName: 'exactInputSingle', args: [{ tokenIn: C.usdc, tokenOut: C.wcent, fee, recipient: C.router, deadline, amountIn, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }] }),
    encodeFunctionData({ abi: ABI.router, functionName: 'unwrapWETH9', args: [minOut, OWNER] })
  ]] }))
];
const withFee = (g) => [call(C.usdc, encodeFunctionData({ abi: ABI.erc20, functionName: 'transfer', args: [C.paymaster, g] })), ...swapCalls];
const requiredCent = (op) => {
  let ver = op.verificationGasLimit; if (maxVer !== 0n && ver > maxVer) ver = maxVer;
  const pmVer = op.paymasterVerificationGasLimit ?? 300000n;
  const pmPost = op.paymasterPostOpGasLimit ?? 50000n;
  let total = op.callGasLimit + ver + op.preVerificationGas + pmVer + pmPost; if (total < minGas) total = minGas;
  return (total * op.maxFeePerGas * coef) / 10000n;
};
async function usdcFor(cent) {
  let amt = cent === 0n ? 0n : ((await quoteIn(cent)) * 115n) / 100n;
  if (amt < minPay) amt = minPay;
  for (let i = 0; i < 6; i++) { if ((await quoteOut(amt)) >= cent) return amt; amt += amt / 20n || 1n; }
  stop('the pool cannot quote a gas fee the paymaster accepts');
}

const op = {
  sender: SA,
  nonce: await read(C.entryPoint, ABI.entryPoint, 'getNonce', [SA, 0n]),
  ...(deployed ? {} : { factory: C.factory, factoryData: encodeFunctionData({ abi: ABI.factory, functionName: 'createAccount', args: [OWNER, [ZERO32, ZERO32], 0n] }) }),
  callData: '0x', callGasLimit: 0n, verificationGasLimit: 0n, preVerificationGas: 0n, maxFeePerGas, maxPriorityFeePerGas: tip,
  paymaster: C.paymaster, paymasterVerificationGasLimit: 500000n, paymasterPostOpGasLimit: 50000n, paymasterData: '0x', signature: '0x'
};
let gasFee = await usdcFor(requiredCent({ callGasLimit: 600000n, verificationGasLimit: 100000n, preVerificationGas: 100000n, paymasterVerificationGasLimit: 500000n, paymasterPostOpGasLimit: 50000n, maxFeePerGas }));
op.callData = batch(withFee(gasFee));
const ephemeral = accounts.privateKeyToAccount(accounts.generatePrivateKey());   // estimation only; never signs anything real
for (let i = 0; i < 2; i++) {
  const est = { ...op, callGasLimit: 0n, verificationGasLimit: 0n, preVerificationGas: 0n };
  est.signature = await ephemeral.signMessage({ message: { raw: opHash({ ...est, paymaster: undefined }) } });
  let r;
  try { r = await rpcTo(BUNDLER, 'eth_estimateUserOperationGas', [toWire(est, false), C.entryPoint]); } catch (e) { stop('the bundler simulation refused the operation: ' + e.message); }
  op.callGasLimit = (BigInt(r.callGasLimit) * 120n) / 100n;
  op.verificationGasLimit = (BigInt(r.verificationGasLimit ?? r.verificationGas) * 110n) / 100n;
  op.preVerificationGas = (BigInt(r.preVerificationGas) * 105n) / 100n;
  op.paymasterVerificationGasLimit = 300000n;
  if (maxVer !== 0n && op.verificationGasLimit > maxVer) stop(`verification gas ${op.verificationGasLimit} is above the paymaster cap ${maxVer}`);
  gasFee = await usdcFor(requiredCent(op));
  op.callData = batch(withFee(gasFee));
}
if (gasFee > FEE_CAP) stop(`the paymaster gas fee would be ${fmtU(gasFee)} USDC, above the ${fmtU(FEE_CAP)} cap`);
if (saUsdc < amountIn + gasFee) stop(`the smart account holds ${fmtU(saUsdc)} USDC, needs ${fmtU(amountIn + gasFee)} (swap + gas)`);
const hash = opHash(op);

console.log('\nPlan (one operation from the smart account, gas paid in USDC):');
console.log(`  1 pay the paymaster ${fmtU(gasFee)} USDC for gas`);
console.log(`  2 approve the swap router ${C.router} for exactly ${fmtU(amountIn)} USDC`);
console.log(`  3 swap ${fmtU(amountIn)} USDC -> at least ${fmtC(minOut)} CENT and send the CENT to ${OWNER}`);
console.log(`  total USDC leaving the smart account: at most ${fmtU(amountIn + gasFee)}`);
console.log(`  operation hash to sign: ${hash}`);
console.log('  Bundler simulation: accepted (gas estimated).');
if (dryRun) { console.log('\nDry run: nothing signed or sent.'); process.exit(0); }

// ================= sign once, send, confirm =================
const ask = (q) => new Promise((res) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); res(a.trim().toLowerCase()); }); });
if ((await ask('\nThis is a swap you are making from your own smart account. Sign and send it? (y/n): ')) !== 'y') stop('you answered no');
const { askHidden } = await import(pathToFileURL(path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'buyer', 'vault-signer.mjs')).href);
const vault = await import(pathToFileURL(path.resolve(libPath)).href);
const entry = vault.list(vault.defaultDir()).find((w) => w.chain === 'evm' && w.status === 'active' && String(w.address).toLowerCase() === OWNER.toLowerCase());
if (!entry) stop('no active vault wallet with that address');
let pass = await askHidden('Vault passphrase (hidden): ');
if (!pass) stop('no passphrase typed');
let signature;
try {
  const opened = vault.openWallet(entry.file, pass, vault.defaultDir());
  const acct = accounts.privateKeyToAccount(opened.secret);
  if (acct.address.toLowerCase() !== OWNER.toLowerCase()) throw new Error('mismatch');
  signature = await acct.signMessage({ message: { raw: hash } });   // the one hash shown above, nothing else
} catch { stop('the vault did not open, or its key does not match the owner'); } finally { pass = null; }
op.signature = signature;
let sent;
try { sent = await rpcTo(BUNDLER, 'eth_sendUserOperation', [toWire(op), C.entryPoint]); } catch (e) { stop('the bundler refused it: ' + e.message); }
console.log(`  sent: user operation ${sent}`);
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 3000));
  const rc = await rpcTo(BUNDLER, 'eth_getUserOperationReceipt', [sent]).catch(() => null);
  if (rc) {
    const tx = (rc.receipt && rc.receipt.transactionHash) || rc.transactionHash;
    const ok = rc.success === true || rc.success === '0x1';
    const [centNow, usdcNow] = await Promise.all([rpc('eth_getBalance', [OWNER, 'latest']).then(BigInt), read(C.usdc, ABI.erc20, 'balanceOf', [SA])]);
    console.log(`  ${ok ? 'confirmed' : 'FAILED on chain'}: transaction ${tx}`);
    console.log(`  owner wallet CENT ${fmtC(centNow)} (was ${fmtC(ownerCentBefore)})   smart account USDC ${fmtU(usdcNow)}`);
    process.exit(ok ? 0 : 3);
  }
}
console.log('  no receipt after 3 minutes; check the explorer with the operation hash above before doing anything else.');
process.exit(3);
