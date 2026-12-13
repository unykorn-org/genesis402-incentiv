#!/usr/bin/env node
// Incentiv round trip, run by the OWNER in a Terminal tab. NOT run by any session.
//   Step 1  approve   Base USDC -> bridge router, exactly the bridge amount (Base tx, needs a little ETH)
//   Step 2  bridge    transferRemote(24101, you, amount) on the router (Base tx, ETH value = Hyperlane gas quote)
//   Step 3  arrive    wait until the USDC shows on Incentiv (read only)
//   Step 4  pay       buy ONE call from a paid route: signed type-2 tx on Incentiv (needs CENT for gas), max 0.01 USDC
// Each on-chain action shows its numbers and waits for y/n. Amounts above the caps are refused. The vault signs: one hidden
// passphrase prompt, nothing else is typed. No key is read from env, argv or disk by this script.
//
//   $env:INCENTIV_BUYER_ADDRESS = '0x7d9a65d06dcc435a52D5880C6310Bd6E96c156DB'
//   node scripts/incentiv-roundtrip.mjs --url https://genesis402.com/<paid-route> [--bridge-usdc 3.00] [--pay-max-usdc 0.01]
//        [--method GET] [--data JSON] [--dry-run] [--skip-bridge] [--resume]
// --dry-run: read-only checks and the plan; no passphrase, no signing, no transaction, no purchase.
// --skip-bridge: the USDC is already on Incentiv; do step 4 only.
// --to-smart-account: bridge to the buyer's own Incentiv smart account (factory getAddress(owner,[0,0],0), read live) and stop
//           after arrival. That account pays incentiv-userop payments and gas in USDC; it is controlled by the same vault key.
// --resume: step 4 was paid but its answer was uncertain (503 with a settle ticket, or no answer). Re-sends THAT signed
//           payment with its X-SETTLE-TICKET from the buyer's pending-purchase state file. No passphrase, nothing is
//           signed, no new payment. (A plain re-run does the same for a pending route: it never signs a second payment.)
// The settle ticket is a private bearer secret: it is kept in the state file (mode 600, INCENTIV_BUYER_STATE_FILE or
// INCENTIV_BUYER_STATE overrides the path) and is never printed. A pending purchase the rail will never resolve is cleared
// only with `node buyer/buy.mjs --abandon <url>` (review 1211d M-2; docs/TURN-ON.md).
import readline from 'node:readline';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.join(here, '..', 'buyer');
const { buy, parseUsdc, BuyerRefusal, USDC: INC_USDC, CHAIN_ID: INC_CHAIN, DEFAULT_RPC, HARD_CEILING_ATOMIC, checkTxFees, redactTicket, pendingFor } = await import(pathToFileURL(path.join(pkg, 'lib.mjs')).href);
const { makeSigner } = await import(pathToFileURL(path.join(pkg, 'vault-signer.mjs')).href);
const { setSessionSigner } = await import(pathToFileURL(path.join(pkg, 'session-signer.mjs')).href);

// ---- fixed facts (sources: docs/incentiv/BUY-SIDE-AND-AGENTS.md; contracts read on-chain 2026-12-11) -------------------
const BASE_RPCS = ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'];
const BASE_CHAIN = 8453;
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const ROUTER = '0xBBDE7EFB7a1AB3ED9122a14b33dC5C07D982367E';       // Hyperlane collateral router on Base; bridge.incentiv.io config
const BRIDGE_CAP = 3_000_000n;                                      // 3.00 USDC
const PAY_CAP = HARD_CEILING_ATOMIC;                                // 0.01 USDC: the buyer's compiled ceiling (lib.mjs), not a flag
const ETH_FEE_CAP = 500_000_000_000_000n;                           // 0.0005 ETH for the Hyperlane gas payment (quote was ~0.00011)
const ARRIVE_TIMEOUT_MS = 15 * 60 * 1000;

const argv = process.argv.slice(2);
const stop = (m) => { console.error('\nSTOPPED: ' + m + '\nNothing further was sent.'); process.exit(1); };
// Review 1211 M-3: every flag at most once (no "first one wins" cap games), known flags only, value flags need a value.
const VALUE_FLAGS = ['url', 'bridge-usdc', 'pay-max-usdc', 'method', 'data'], BOOL_FLAGS = ['dry-run', 'skip-bridge', 'resume', 'to-smart-account'];
{
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) stop(`unexpected argument: ${a}`);
    const n = a.slice(2);
    if (seen.has(n)) stop(`duplicate option: ${a}`);
    seen.add(n);
    if (VALUE_FLAGS.includes(n)) { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) stop(`option ${a} needs a value`); i++; }
    else if (!BOOL_FLAGS.includes(n)) stop(`unknown option: ${a}`);
  }
}
const flag = (n) => argv.includes('--' + n);
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i > -1 ? argv[i + 1] : d; };

const BUYER = String(process.env.INCENTIV_BUYER_ADDRESS || '');
if (!/^0x[0-9a-fA-F]{40}$/.test(BUYER)) stop('set INCENTIV_BUYER_ADDRESS to the sealed vault wallet address (public address only)');
const url = opt('url', '');
if (!url) stop('give --url <paid route on the rail>');
let bridgeAmt, payMax;
try { bridgeAmt = parseUsdc(opt('bridge-usdc', '3.00')); payMax = parseUsdc(opt('pay-max-usdc', '0.01')); } catch (e) { stop(e.message); }
if (bridgeAmt <= 0n || payMax <= 0n) stop('amounts must be above zero');
if (bridgeAmt > BRIDGE_CAP) stop(`bridge amount ${fmt(bridgeAmt)} USDC is above the 3.00 USDC cap`);
if (payMax > PAY_CAP) stop(`pay amount ${fmt(payMax)} USDC is above the 0.01 USDC cap`);
const dryRun = flag('dry-run'), skipBridge = flag('skip-bridge');
const rpcIncentiv = process.env.INCENTIV_RPC_URL || DEFAULT_RPC;
const method = (opt('method', 'GET')).toUpperCase(), data = opt('data', null);
// Review 1211c I-2: status and body of the rail's answer, never the settle ticket.
const report = (result) => {
  console.log(`\nDONE. paid=${result.paid} HTTP ${result.status}${result.resumed ? ' (re-sent the recorded payment)' : ''}${result.resends ? ` after ${result.resends} re-send(s)` : ''}`);
  console.log('answer: ' + JSON.stringify(redactTicket(result.body)));
  if (result.pending) console.log(`PENDING: the payment may be on chain. Nothing more was signed. Re-run with --resume later${result.pendingSaved === false ? ' (WARNING: the state file could not be written; keep this output)' : ''}.`);
  if (result.paymentResponse) console.log('payment-response header present (settlement receipt)');
};

function fmt(a) { const s = a.toString().padStart(7, '0'); return s.slice(0, -6) + '.' + s.slice(-6); }
function fmtEth(w) { return (Number(w) / 1e18).toFixed(6); }

// ---- viem (not a dependency here: use the install next to the vault lib) ------------------------------------------
const libPath = process.env.INCENTIV_VAULT_LIB || 'C:/Users/Kevan/GitHub_Audit/UnyKorn-X402-aws/tools/keygen/vault-lib.mjs';
let viem;
try { viem = await import('viem'); } catch { viem = await import(pathToFileURL(createRequire(path.resolve(libPath)).resolve('viem')).href); }
const { encodeFunctionData, decodeFunctionResult, parseAbi, pad, getAddress } = viem;

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
const ROUTER_ABI = parseAbi([
  'function wrappedToken() view returns (address)',
  'function routers(uint32) view returns (bytes32)',
  'function quoteTransferRemote(uint32,bytes32,uint256) view returns ((address token,uint256 amount)[])',
  'function transferRemote(uint32,bytes32,uint256) payable returns (bytes32)'
]);

async function rpc(urls, method, params) {
  let last;
  for (const u of [].concat(urls)) {
    try {
      const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20000) });
      const j = await r.json();
      if (j.error) { last = new Error(`${method}: ${j.error.message}`); continue; }
      return j.result;
    } catch (e) { last = e; }
  }
  throw last;
}
const call = async (urls, to, abi, fn, args = []) => decodeFunctionResult({ abi, functionName: fn, data: await rpc(urls, 'eth_call', [{ to, data: encodeFunctionData({ abi, functionName: fn, args }) }, 'latest']) });

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (a) => { rl.close(); resolve(a.trim().toLowerCase()); });
  });
}
async function confirmStep(title, lines) {
  console.log('\n--- ' + title + ' ---'); for (const l of lines) console.log('  ' + l);
  if ((await ask('Proceed with this on-chain action? (y/n): ')) !== 'y') stop(`you answered no at: ${title}`);
}

async function sendBase(signer, to, data, value, label) {
  const [nonceHex, gp, tip] = await Promise.all([rpc(BASE_RPCS, 'eth_getTransactionCount', [signer.address, 'pending']), rpc(BASE_RPCS, 'eth_gasPrice', []), rpc(BASE_RPCS, 'eth_maxPriorityFeePerGas', [])]);
  const est = BigInt(await rpc(BASE_RPCS, 'eth_estimateGas', [{ from: signer.address, to, data, value: '0x' + value.toString(16) }]));
  const gas = est + est / 4n;
  const tx = { type: 'eip1559', chainId: BASE_CHAIN, to, value, data, gas, nonce: parseInt(nonceHex, 16), maxFeePerGas: BigInt(gp) * 2n, maxPriorityFeePerGas: BigInt(tip) };
  // Review 1211b M-B: gas and fee bounded by lib.mjs FEE_CEILINGS (the vault signer refuses too); stop before signing.
  try { checkTxFees(tx); } catch (e) { stop(`${label}: ${e.message} Nothing was signed for this step`); }
  const raw = await signer.signTransaction(tx);
  const hash = await rpc(BASE_RPCS, 'eth_sendRawTransaction', [raw]);
  console.log(`  ${label} submitted: https://basescan.org/tx/${hash}`);
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const rc = await rpc(BASE_RPCS, 'eth_getTransactionReceipt', [hash]).catch(() => null);
    if (rc) { if (rc.status !== '0x1') stop(`${label} reverted: https://basescan.org/tx/${hash}`); console.log(`  ${label} confirmed in block ${parseInt(rc.blockNumber, 16)}`); return hash; }
  }
  stop(`${label} not confirmed after 3 minutes; check https://basescan.org/tx/${hash} before doing anything else`);
}

if (flag('resume')) {
  const env = process.env.INCENTIV_BUYER_STATE ? { INCENTIV_BUYER_STATE: process.env.INCENTIV_BUYER_STATE } : {};
  let pend;
  try { pend = pendingFor({ url, method, data, env }); } catch (e) { stop(e.message); }
  if (!pend) stop(`no pending purchase recorded for ${method} ${url}; nothing to resume`);
  console.log(`Pending purchase: ${pend.route}  tx ${pend.tx_hash || 'unknown'}  settle ticket ${pend.has_ticket ? 'held' : 'none'}  since ${pend.since}`);
  if (dryRun) { console.log('Dry run: nothing re-sent.'); process.exit(0); }
  let result;
  try { result = await buy({ url, method, data, rpcUrl: rpcIncentiv, env, resumeOnly: true }); } catch (e) { stop(e instanceof BuyerRefusal ? `${e.code}: ${e.message}` : e.message); }
  report(result);
  process.exitCode = result.status >= 200 && result.status < 300 ? 0 : 3;
} else {
// ================= read-only preflight =================================================================================
console.log(`Incentiv round trip  buyer ${BUYER}  bridge ${fmt(bridgeAmt)} USDC  pay max ${fmt(payMax)} USDC  ${dryRun ? '(DRY RUN)' : ''}`);
const FACTORY = '0xfED842F3C1d054361A840AE863C0b72db5CB2a32';
const toSA = flag('to-smart-account');
if (toSA && skipBridge) stop('--to-smart-account bridges; it cannot be used with --skip-bridge');
const DEST = toSA ? getAddress(await call(rpcIncentiv, FACTORY, parseAbi(['function getAddress(address,bytes32[2],uint256) view returns (address)']), 'getAddress', [BUYER, [pad('0x0'), pad('0x0')], 0n])) : BUYER;
if (toSA) console.log(`Destination: your Incentiv smart account ${DEST} (owner ${BUYER}, from factory ${FACTORY})`);
const recipient = pad(DEST.toLowerCase(), { size: 32 });
const incUsdcBefore = await call(rpcIncentiv, INC_USDC, ERC20, 'balanceOf', [DEST]);
const cent = BigInt(await rpc(rpcIncentiv, 'eth_getBalance', [BUYER, 'latest']));
const chainId = parseInt(await rpc(rpcIncentiv, 'eth_chainId', []), 16);
if (chainId !== INC_CHAIN) stop(`Incentiv RPC reports chain ${chainId}, expected ${INC_CHAIN}`);
console.log(`Incentiv: USDC ${fmt(incUsdcBefore)}  CENT ${fmtEth(cent)}`);

let fee = 0n;
if (!skipBridge) {
  const [wrapped, routerOn24101, baseUsdc, baseEth, allowance] = await Promise.all([
    call(BASE_RPCS, ROUTER, ROUTER_ABI, 'wrappedToken'),
    call(BASE_RPCS, ROUTER, ROUTER_ABI, 'routers', [INC_CHAIN]),
    call(BASE_RPCS, BASE_USDC, ERC20, 'balanceOf', [BUYER]),
    rpc(BASE_RPCS, 'eth_getBalance', [BUYER, 'latest']).then(BigInt),
    call(BASE_RPCS, BASE_USDC, ERC20, 'allowance', [BUYER, ROUTER])
  ]);
  if (getAddress(wrapped) !== getAddress(BASE_USDC)) stop('router wrappedToken() is not Base USDC; the route is not what this script was written for');
  if (getAddress('0x' + routerOn24101.slice(-40)) !== getAddress(INC_USDC)) stop('router does not point to the Incentiv USDC on domain 24101');
  const quote = await call(BASE_RPCS, ROUTER, ROUTER_ABI, 'quoteTransferRemote', [INC_CHAIN, recipient, bridgeAmt]);
  fee = quote.filter((q) => q.token === '0x0000000000000000000000000000000000000000').reduce((a, q) => a + q.amount, 0n);
  const tokenCharge = quote.filter((q) => getAddress(q.token) === getAddress(BASE_USDC)).reduce((a, q) => a + q.amount, 0n);
  console.log(`Base: USDC ${fmt(baseUsdc)}  ETH ${fmtEth(baseEth)}  allowance to router ${fmt(allowance)}`);
  console.log(`Bridge quote: ETH fee ${fmtEth(fee)} (cap ${fmtEth(ETH_FEE_CAP)}), USDC debited ${fmt(tokenCharge)}`);
  if (fee > ETH_FEE_CAP) stop(`the bridge ETH fee ${fmtEth(fee)} is above the cap ${fmtEth(ETH_FEE_CAP)}`);
  if (tokenCharge > bridgeAmt) stop(`the router would take ${fmt(tokenCharge)} USDC, more than the ${fmt(bridgeAmt)} you set; refusing`);
  if (baseUsdc < bridgeAmt) stop(`buyer holds ${fmt(baseUsdc)} USDC on Base, needs ${fmt(bridgeAmt)}`);
  if (baseEth < fee + 200_000_000_000_000n) stop(`buyer holds ${fmtEth(baseEth)} ETH on Base, needs the ${fmtEth(fee)} fee plus gas`);
}
const centNeeded = 120000n * BigInt(await rpc(rpcIncentiv, 'eth_gasPrice', [])) * 2n;
console.log(`Incentiv gas for the payment: up to ${fmtEth(centNeeded)} CENT; buyer holds ${fmtEth(cent)} CENT${cent < centNeeded ? '  <-- NOT ENOUGH: step 4 will refuse until CENT is added (no faucet or gas-drop is verified)' : ''}`);
console.log('\nPlan:' + (skipBridge ? '' : `\n  1 approve ${fmt(bridgeAmt)} USDC to ${ROUTER} on Base\n  2 bridge ${fmt(bridgeAmt)} USDC to ${DEST} on Incentiv (ETH fee ${fmtEth(fee)})\n  3 wait for arrival`) + (toSA ? '\n  (stops after arrival; no payment)' : `\n  4 pay one call at ${url}, max ${fmt(payMax)} USDC, gas in CENT`));
if (dryRun) { console.log('\nDry run: checks passed or were reported above. No passphrase asked, nothing signed or sent.'); process.exit(0); }

// ================= unlock once, then act with y/n before each action ===================================================
if ((await ask('\nUnlock the vault wallet and begin? (y/n): ')) !== 'y') stop('cancelled before unlocking');
// The vault signer enforces the pay cap itself (review 1211 M-3) and signs Base only for steps 1-2 (capped and confirmed above).
const signer = await makeSigner(process.env, {}, { maxUsdcAtomic: payMax, allowChains: [BASE_CHAIN] });
if (signer.address.toLowerCase() !== BUYER.toLowerCase()) stop('unlocked wallet does not match INCENTIV_BUYER_ADDRESS');

if (!skipBridge) {
  const allowance = await call(BASE_RPCS, BASE_USDC, ERC20, 'allowance', [BUYER, ROUTER]);
  if (allowance < bridgeAmt) {
    await confirmStep('Step 1: approve', [`Base USDC approve(spender ${ROUTER}, ${fmt(bridgeAmt)} USDC)`, 'exact amount, not unlimited', 'cost: Base gas only']);
    await sendBase(signer, BASE_USDC, encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [ROUTER, bridgeAmt] }), 0n, 'approve');
  } else console.log(`\nStep 1 skipped: allowance ${fmt(allowance)} already covers ${fmt(bridgeAmt)}.`);

  const quote2 = await call(BASE_RPCS, ROUTER, ROUTER_ABI, 'quoteTransferRemote', [INC_CHAIN, recipient, bridgeAmt]);   // re-quote right before sending
  const fee2 = quote2.filter((q) => q.token === '0x0000000000000000000000000000000000000000').reduce((a, q) => a + q.amount, 0n);
  if (fee2 > ETH_FEE_CAP) stop(`bridge fee moved to ${fmtEth(fee2)} ETH, above the cap`);
  await confirmStep('Step 2: bridge', [`router ${ROUTER}: transferRemote(24101, ${DEST}, ${fmt(bridgeAmt)} USDC)`, `ETH value sent with the call: ${fmtEth(fee2)} (Hyperlane gas)`, 'USDC leaves Base now; arrival is on Incentiv']);
  await sendBase(signer, ROUTER, encodeFunctionData({ abi: ROUTER_ABI, functionName: 'transferRemote', args: [INC_CHAIN, recipient, bridgeAmt] }), fee2, 'bridge');

  console.log('\nStep 3: waiting for USDC on Incentiv (up to 15 minutes; Ctrl+C is safe, then re-run with --skip-bridge)');
  const t0 = Date.now();
  for (;;) {
    const now = await call(rpcIncentiv, INC_USDC, ERC20, 'balanceOf', [DEST]);
    if (now >= incUsdcBefore + bridgeAmt) { console.log(`  arrived: Incentiv USDC ${fmt(now)}`); break; }
    if (Date.now() - t0 > ARRIVE_TIMEOUT_MS) stop('USDC has not arrived on Incentiv after 15 minutes. Track it at https://explorer.bridge.incentiv.io before doing anything else');
    await new Promise((r) => setTimeout(r, 15000));
  }
}

if (toSA) { console.log(`\nDone: the USDC is in your smart account ${DEST}. Nothing further was sent.`); process.exit(0); }
const centNow = BigInt(await rpc(rpcIncentiv, 'eth_getBalance', [BUYER, 'latest']));
if (centNow < centNeeded) stop(`buyer holds ${fmtEth(centNow)} CENT on Incentiv, needs about ${fmtEth(centNeeded)} for gas. Add CENT, then re-run with --skip-bridge. The bridged USDC is safe on Incentiv`);

setSessionSigner(signer);
const sessionModule = path.join(pkg, 'session-signer.mjs');
const common = { url, maxUsdc: fmt(payMax), method, data, rpcUrl: rpcIncentiv, env: { INCENTIV_BUYER_SIGNER_MODULE: sessionModule, ...(process.env.INCENTIV_BUYER_STATE ? { INCENTIV_BUYER_STATE: process.env.INCENTIV_BUYER_STATE } : {}) } };
let planned;
try { planned = await buy({ ...common, dryRun: true }); } catch (e) { if (e instanceof BuyerRefusal) stop(`${e.code}: ${e.message}`); throw e; }
if (!planned.dryRun) stop(`the route did not ask for payment (HTTP ${planned.status}); nothing to buy`);
if (planned.pending) stop(`a purchase on this route is already pending (tx ${planned.pending.tx_hash || 'unknown'}). Re-run with --resume: it re-sends that payment and never signs a new one`);
await confirmStep('Step 4: pay', [`${planned.plan.amountUsdc} USDC to ${planned.plan.payTo} on Incentiv (eip155:24101), scheme ${planned.plan.scheme}`, `asset ${planned.plan.asset}`, `route ${url}`, `cap ${fmt(payMax)} USDC; one payment is signed; an uncertain answer is re-sent with its settle ticket, never paid twice`]);
// Review 1211 M-4: pay only the offer confirmed above. If the live 402 names another payTo, amount, asset, network or scheme,
// buy() refuses before signing.
const expect = { payTo: planned.plan.payTo, amount: planned.plan.amountAtomic, asset: planned.plan.asset, network: planned.plan.network, scheme: planned.plan.scheme };
let result;
try { result = await buy({ ...common, dryRun: false, expect }); } catch (e) { if (e instanceof BuyerRefusal) stop(`${e.code}: ${e.message}`); throw e; }
report(result);
const after = await call(rpcIncentiv, INC_USDC, ERC20, 'balanceOf', [BUYER]);
console.log(`Incentiv USDC now ${fmt(after)}`);
}
