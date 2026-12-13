#!/usr/bin/env node
/**
 * Plain EOA swap on Incentiv Mainnet (chain 24101): USDC -> native CENT via QuoterV2 + SwapRouter.
 * Interactive TTY Wallet Vault passphrase prompt; strict integer cap of 0.50 USDC.
 *
 * Usage:
 *   node scripts/swap-eoa-usdc-to-cent.mjs --usdc 0.35 [--dry-run]
 */
import readline from 'node:readline';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { askHidden } from '../buyer/vault-signer.mjs';
import { CHAIN_ID, checkTxFees } from '../buyer/lib.mjs';

const RPC_URL = process.env.INCENTIV_RPC_URL || 'https://rpc.incentiv.io';
const SWAP_CAP_ATOMIC = 500_000n; // 0.50 USDC compiled ceiling
const C = Object.freeze({
  usdc: '0x16e43840d8D79896A389a3De85aB0B0210C05685',
  wcent: '0xB0f0A14A50F14dc9e6476d61C00cF0375Dd4EB04',
  quoter: '0x1d317fFfBc3Bda5aA06F9f8f506e8C6082dC415A',
  router: '0x4a66A8bA9704DD06fE52A027f2B16a3F5D11B048',
  poolFee: 3000
});

const libPath = process.env.INCENTIV_VAULT_LIB || 'C:/Users/Kevan/GitHub_Audit/UnyKorn-X402-aws/tools/keygen/vault-lib.mjs';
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
const { parseAbi, encodeFunctionData, decodeFunctionResult, getAddress } = viem;

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const dryRun = argv.includes('--dry-run');
const owner = String(process.env.INCENTIV_BUYER_ADDRESS || '0x7d9a65d06dcc435a52D5880C6310Bd6E96c156DB').trim();
if (!/^0x[0-9a-fA-F]{40}$/.test(owner)) throw new Error('Invalid INCENTIV_BUYER_ADDRESS');
const usdcStr = opt('usdc', '0.35');
if (!/^\d+(?:\.\d{1,6})?$/.test(usdcStr)) throw new Error('--usdc must be a plain decimal amount like 0.35');
const [w, f = ''] = usdcStr.split('.');
const amountIn = BigInt(w + f.padEnd(6, '0'));
if (amountIn <= 0n || amountIn > SWAP_CAP_ATOMIC) throw new Error(`--usdc must be in (0, 0.50] USDC`);

const ABI = {
  erc20: parseAbi([
    'function balanceOf(address) view returns (uint256)',
    'function allowance(address,address) view returns (uint256)',
    'function approve(address,uint256) returns (bool)'
  ]),
  quoter: parseAbi([
    'struct P { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
    'function quoteExactInputSingle(P params) returns (uint256 amountOut, uint160, uint32, uint256)'
  ]),
  router: parseAbi([
    'struct S { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
    'function exactInputSingle(S params) payable returns (uint256)',
    'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
    'function multicall(bytes[] data) payable returns (bytes[])'
  ])
};

async function rpc(method, params) {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; unykorn-incentiv)' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(20000)
      });
      const j = await r.json();
      if (j.error) throw new Error(`${method}: ${j.error.message}`);
      return j.result;
    } catch (e) {
      lastErr = e;
      await new Promise((res) => setTimeout(res, 600 * (i + 1)));
    }
  }
  throw lastErr;
}
const read = async (to, abi, fn, args = []) => decodeFunctionResult({
  abi,
  functionName: fn,
  data: await rpc('eth_call', [{ to, data: encodeFunctionData({ abi, functionName: fn, args }) }, 'latest'])
});

const fmtU = (a) => (Number(a) / 1e6).toFixed(6);
const fmtC = (a) => (Number(a) / 1e18).toFixed(6);

const [usdcBal, centBal, allowance, quoteRes, gasPriceHex] = await Promise.all([
  read(C.usdc, ABI.erc20, 'balanceOf', [owner]),
  rpc('eth_getBalance', [owner, 'latest']).then(BigInt),
  read(C.usdc, ABI.erc20, 'allowance', [owner, C.router]),
  read(C.quoter, ABI.quoter, 'quoteExactInputSingle', [{ tokenIn: C.usdc, tokenOut: C.wcent, amountIn, fee: C.poolFee, sqrtPriceLimitX96: 0n }]),
  rpc('eth_gasPrice', [])
]);
const centOut = Array.isArray(quoteRes) ? quoteRes[0] : quoteRes;
const minOut = (centOut * 97n) / 100n;
const needApprove = allowance < amountIn;

console.log(`EOA ${getAddress(owner)}: USDC=${fmtU(usdcBal)} | CENT=${fmtC(centBal)} | Router allowance=${fmtU(allowance)}`);
console.log(`Quote: ${fmtU(amountIn)} USDC -> ${fmtC(centOut)} CENT (97% min=${fmtC(minOut)} CENT) | approve_needed=${needApprove}`);
if (usdcBal < amountIn) throw new Error(`Insufficient USDC balance ${fmtU(usdcBal)} < ${fmtU(amountIn)}`);
if (dryRun) {
  console.log('Dry run: nothing signed or sent.');
  process.exitCode = 0;
} else {
  const askConfirm = (q) => new Promise((res) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(q, (a) => { rl.close(); res(a.trim().toLowerCase()); });
  });
  if ((await askConfirm(`Swap ${fmtU(amountIn)} USDC -> >=${fmtC(minOut)} CENT via EOA? (y/n): `)) !== 'y') {
    throw new Error('Cancelled by operator.');
  }
  const vault = await import(pathToFileURL(path.resolve(libPath)).href);
  const entry = vault.list(vault.defaultDir()).find((w0) => w0.chain === 'evm' && w0.status === 'active' && w0.address.toLowerCase() === owner.toLowerCase());
  if (!entry) throw new Error(`No active vault wallet for ${owner}`);
  let pass = await askHidden('Vault passphrase (hidden): ');
  if (!pass) throw new Error('Empty passphrase');
  let acct;
  try {
    const opened = vault.openWallet(entry.file, pass, vault.defaultDir());
    acct = accounts.privateKeyToAccount(opened.secret);
    if (acct.address.toLowerCase() !== owner.toLowerCase()) throw new Error('Vault key mismatch');
  } finally {
    pass = null;
  }

  let nonce = Number(await rpc('eth_getTransactionCount', [owner, 'pending']));
  const tip = 1_000_000_000n;
  const maxFeePerGas = BigInt(gasPriceHex) * 2n + tip;

  const waitReceipt = async (txHash) => {
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const rc = await rpc('eth_getTransactionReceipt', [txHash]).catch(() => null);
      if (rc) return rc;
    }
    throw new Error(`Timed out waiting for receipt of ${txHash}`);
  };

  if (needApprove) {
    const appData = encodeFunctionData({ abi: ABI.erc20, functionName: 'approve', args: [C.router, amountIn] });
    const appTx = { type: 'eip1559', chainId: CHAIN_ID, to: C.usdc, value: 0n, nonce: nonce++, gas: 80000n, maxFeePerGas, maxPriorityFeePerGas: tip, data: appData };
    checkTxFees(appTx);
    const appHash = await rpc('eth_sendRawTransaction', [await acct.signTransaction(appTx)]);
    console.log(`approve tx: ${appHash}`);
    const rcApp = await waitReceipt(appHash);
    if (rcApp.status !== '0x1') throw new Error(`approve reverted (${appHash})`);
  }

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const swapData = encodeFunctionData({
    abi: ABI.router,
    functionName: 'multicall',
    args: [[
      encodeFunctionData({
        abi: ABI.router,
        functionName: 'exactInputSingle',
        args: [{ tokenIn: C.usdc, tokenOut: C.wcent, fee: C.poolFee, recipient: C.router, deadline, amountIn, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }]
      }),
      encodeFunctionData({ abi: ABI.router, functionName: 'unwrapWETH9', args: [minOut, owner] })
    ]]
  });
  const swapGas = BigInt(await rpc('eth_estimateGas', [{ from: owner, to: C.router, data: swapData }])) * 120n / 100n;
  const txSwap = {
    type: 'eip1559',
    chainId: CHAIN_ID,
    to: C.router,
    value: 0n,
    nonce: nonce++,
    gas: swapGas > 120000n ? swapGas : 260000n,
    maxFeePerGas,
    maxPriorityFeePerGas: tip,
    data: swapData
  };
  const swapHash = await rpc('eth_sendRawTransaction', [await acct.signTransaction(txSwap)]);
  console.log(`swap tx: ${swapHash}`);
  const rcSwap = await waitReceipt(swapHash);
  if (rcSwap.status !== '0x1') throw new Error(`swap reverted (${swapHash})`);
  const [usdcAfter, centAfter] = await Promise.all([
    read(C.usdc, ABI.erc20, 'balanceOf', [owner]),
    rpc('eth_getBalance', [owner, 'latest']).then(BigInt)
  ]);
  console.log(`DONE: EOA USDC=${fmtU(usdcAfter)} (was ${fmtU(usdcBal)}) | EOA CENT=${fmtC(centAfter)} (was ${fmtC(centBal)})`);
}
