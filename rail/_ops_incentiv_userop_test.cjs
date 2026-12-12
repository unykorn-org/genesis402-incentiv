// incentiv-userop lane tests (Incentiv SPEC.md section 4; @incentiv/x402 0.2.1). The facilitator and the RPC are mocked at
// the HTTP boundary (deps.request). No network, no keys, no money.
//   NODE_PATH=<repo>/node_modules node _ops_incentiv_userop_test.cjs
'use strict';
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'incentiv-userop-test-'));
process.env.GENESIS402_OWED = path.join(TMP, 'owed.json');
process.env.TELEGRAM_BOT_TOKEN = 'disabled';

const { encodeFunctionData, parseAbi, pad, keccak256, encodeAbiParameters, toHex } = require('viem');
const inc = require('./_ops_incentiv.cjs');

const USDC = inc.DEFAULT_USDC;
const PM = inc.DEFAULT_PAYMASTER;
const EP = inc.ENTRY_POINT;
const PAYTO = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';
const SENDER = '0x4444444444444444444444444444444444444444';
const BUNDLE = '0x' + 'b1'.repeat(32);
const PRICE_USD = 0.25;
const ATOMIC = 250000n;
const NOW = 1800000000;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
let n = 0, failed = 0, fileN = 0;
const t = async (name, fn) => { try { await fn(); n++; console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ' :: ' + (e && e.stack || e)); } };

const erc20 = parseAbi(['function transfer(address to, uint256 amount)']);
const account = parseAbi(['function executeBatch(address[] dest, uint256[] value, bytes[] func)']);
const xfer = (to, amt) => encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [to, amt] });

/** A wire user operation paying `amount` to `payTo` (with the paymaster gas transfer unless noPaymaster). */
function makePayment(o = {}) {
  const validUntil = o.validUntil !== undefined ? o.validUntil : NOW + 60;
  const paymentId = o.paymentId || ('0x' + 'a7'.repeat(32));
  const laneFor = o.laneValidUntil !== undefined ? o.laneValidUntil : validUntil;
  const key = BigInt(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint64' }], [paymentId, BigInt(laneFor)]))) >> 64n;
  const nonce = (key << 64n) | 0n;
  const token = o.token || USDC;
  let calls = o.noPaymaster
    ? [{ to: token, value: 0n, data: xfer(o.payTo || PAYTO, o.amount !== undefined ? o.amount : ATOMIC) }]
    : [{ to: o.gasToken || USDC, value: 0n, data: xfer(o.gasTo || PM, 26000n) }, { to: token, value: o.value || 0n, data: xfer(o.payTo || PAYTO, o.amount !== undefined ? o.amount : ATOMIC) }];
  if (o.extraCall) calls = calls.concat([{ to: USDC, value: 0n, data: xfer(OTHER, 1n) }]);
  let callData = o.rawCallData || encodeFunctionData({ abi: account, functionName: 'executeBatch', args: [calls.map((c) => c.to), calls.map((c) => c.value), calls.map((c) => c.data)] });
  if (o.mutate) callData = o.mutate(callData);
  const op = { sender: SENDER, nonce: toHex(nonce), callData, callGasLimit: '0x30000', verificationGasLimit: '0x30000', preVerificationGas: '0x10000',
    maxFeePerGas: '0x3b9aca00', maxPriorityFeePerGas: '0x3b9aca00', signature: '0x' + '11'.repeat(65) };
  if (!o.noPaymaster) Object.assign(op, { paymaster: o.paymaster || PM, paymasterVerificationGasLimit: '0x10000', paymasterPostOpGasLimit: '0x10000', paymasterData: o.paymasterData || '0x' });
  const hash = inc.computeUserOpHash(inc.opFromWire(op), EP, 24101);
  const req = inc.requirementsFor('incentiv-userop', ATOMIC.toString(), { usdc: USDC, payTo: PAYTO });
  return { payment: { x402Version: 2, accepted: Object.assign({}, req, o.accepted || {}), payload: { userOperation: op, userOpHash: o.userOpHash || hash, paymentId, validUntil } }, hash };
}

/** A bundle receipt: [previous op's event?] [paymaster fee transfer] [payment transfer] [this op's event]. */
function receipt(hash, o = {}) {
  const ev = (h, success) => ({ address: EP, topics: ['0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f', h, pad(SENDER), pad(PM)],
    data: '0x' + [1n, success ? 1n : 0n, 5n, 6n].map((x) => x.toString(16).padStart(64, '0')).join('') });
  const tr = (from, to, amt) => ({ address: USDC, topics: [TRANSFER_TOPIC, pad(from), pad(to)], data: pad(toHex(amt)) });
  const logs = [];
  if (o.payBeforePrev) logs.push(tr(SENDER, PAYTO, ATOMIC));
  if (o.prevOp || o.payBeforePrev) logs.push(ev('0x' + 'cc'.repeat(32), true));
  logs.push(tr(SENDER, PM, 26000n));
  if (!o.payBeforePrev && !o.noTransfer) logs.push(tr(SENDER, o.transferTo || PAYTO, o.transferAmount !== undefined ? o.transferAmount : ATOMIC));
  logs.push(ev(hash, o.success !== false));
  return { status: o.txStatus || '0x1', transactionHash: BUNDLE, logs };
}

/** deps.request mock. script: { verify, settle, rpc: { receipt: () => obj|null, logs: () => [] } }. Records every call. */
function mock(script = {}) {
  const calls = [];
  const s = Object.assign({
    verify: () => ({ status: 200, json: { isValid: true, payer: SENDER } }),
    settle: (b) => ({ status: 200, json: { success: true, transaction: BUNDLE, network: 'eip155:24101', payer: SENDER, amount: b.paymentRequirements.amount } })
  }, script);
  const request = async (method, url, body) => {
    calls.push({ method, url, body });
    if (url.endsWith('/health')) return { status: 200, json: { status: 'ok' } };
    if (url.endsWith('/supported')) return { status: 200, json: { kinds: inc.SCHEMES.map((x) => ({ x402Version: 2, scheme: x, network: 'eip155:24101' })) } };
    if (url.endsWith('/verify')) { const r = s.verify(body); if (r instanceof Error) throw r; return r; }
    if (url.endsWith('/settle')) { const r = s.settle(body); if (r instanceof Error) throw r; return r; }
    if (url.endsWith('/rpc')) {
      const m = body.method;
      if (m === 'eth_blockNumber') return { status: 200, json: { jsonrpc: '2.0', id: 1, result: '0x100000' } };
      if (m === 'eth_getLogs') return { status: 200, json: { jsonrpc: '2.0', id: 1, result: s.rpc && s.rpc.logs ? s.rpc.logs(body) : [] } };
      if (m === 'eth_getTransactionReceipt') return { status: 200, json: { jsonrpc: '2.0', id: 1, result: s.rpc && s.rpc.receipt ? s.rpc.receipt(body) : null } };
    }
    return { status: 404, json: { error: 'not_found' } };
  };
  return { request, calls, facilitatorCalls: () => calls.filter((c) => /\/(verify|settle)$/.test(c.url)) };
}
const env = (extra) => Object.assign({ INCENTIV_ENABLED: 'true', INCENTIV_USEROP_ENABLED: 'true', INCENTIV_PAYTO: PAYTO, INCENTIV_FACILITATOR_URL: 'https://fac.test',
  INCENTIV_RPC_URL: 'https://chain.test/rpc', GENESIS402_INCENTIV_PENDING: path.join(TMP, 'pending-' + (++fileN) + '.json') }, extra || {});
const settle = (payment, m, e, ctx) => inc.settle(payment, Object.assign({ priceUsd: PRICE_USD, bind: 'task|{}' }, ctx || {}), { nowS: NOW, request: m.request }, e);

(async () => {
  // ---------- offer ----------
  await t('switched on: the 402 offers incentiv-userop beside incentiv-eoa-tx, with the pinned EntryPoint', async () => {
    const a = inc.acceptsFor({ payable: true }, PRICE_USD, env());
    assert.deepStrictEqual(a.map((x) => x.scheme), ['incentiv-eoa-tx', 'incentiv-userop']);
    const u = a.find((x) => x.scheme === 'incentiv-userop');
    assert.strictEqual(u.extra.entryPoint, EP);
    assert.strictEqual(u.amount, '250000');
    assert.ok(u.maxTimeoutSeconds >= 30 && u.maxTimeoutSeconds <= 300, 'incentiv-mcp requires a 30-300 s window');
  });
  await t('switched off (default): only incentiv-eoa-tx is offered, exactly as before', async () => {
    const a = inc.acceptsFor({ payable: true }, PRICE_USD, env({ INCENTIV_USEROP_ENABLED: undefined }));
    assert.deepStrictEqual(a.map((x) => x.scheme), ['incentiv-eoa-tx']);
    const b = inc.acceptsFor({ payable: true }, PRICE_USD, env({ INCENTIV_USEROP_ENABLED: 'TRUE' }));
    assert.deepStrictEqual(b.map((x) => x.scheme), ['incentiv-eoa-tx'], 'only the exact string "true" switches it on');
  });
  await t('lane status lists both schemes when on', async () => {
    const m = mock();
    const s = await inc.laneStatus({ request: m.request, store: { health: () => 'ok' } }, env());
    assert.strictEqual(s.payable, true);
    assert.deepStrictEqual(s.schemes, ['incentiv-eoa-tx', 'incentiv-userop']);
  });
  await t('a malformed paymaster override keeps the lane unpayable', async () => {
    const c = inc.config(env({ INCENTIV_PAYMASTER_ADDRESS: '0x12' }));
    assert.strictEqual(c.ready, false);
    assert.ok(c.problems.includes('incentiv_paymaster_address_malformed'));
  });

  // ---------- happy paths ----------
  await t('paymaster form: delivered only after the chain shows the operation succeeded with the exact transfer inside it', async () => {
    const { payment, hash } = makePayment();
    const m = mock({ rpc: { receipt: () => receipt(hash) } });
    const s = await settle(payment, m, env());
    assert.strictEqual(s.ok, true, JSON.stringify(s));
    assert.strictEqual(s.txHash, hash, 'the ledger key is the operation hash (unique per payment), not the shared bundle tx');
    assert.strictEqual(s.bundleTx, BUNDLE);
    assert.strictEqual(s.payer, SENDER.toLowerCase());
    assert.strictEqual(s.scheme, 'incentiv-userop');
    assert.ok(m.calls.some((c) => c.body && c.body.method === 'eth_getTransactionReceipt'), 'the chain was read');
  });
  await t('no-paymaster form (gas in CENT) is accepted', async () => {
    const { payment, hash } = makePayment({ noPaymaster: true });
    const m = mock({ rpc: { receipt: () => receipt(hash) } });
    const s = await settle(payment, m, env());
    assert.strictEqual(s.ok, true, JSON.stringify(s));
  });

  // ---------- refused locally: nothing reaches the facilitator ----------
  const refusals = [
    ['pays a different recipient', { payTo: OTHER }, 'payto_mismatch'],
    ['pays less than the price', { amount: ATOMIC - 1n }, 'amount_mismatch'],
    ['pays more than the price', { amount: ATOMIC + 1n }, 'amount_mismatch'],
    ['transfers a different token', { token: OTHER }, 'asset_mismatch'],
    ['carries an extra call', { extraCall: true }, 'invalid_payload'],
    ['sends native value with the payment', { value: 1n }, 'invalid_payload'],
    ['names a different paymaster', { paymaster: OTHER }, 'invalid_payload'],
    ['has non-empty paymasterData', { paymasterData: '0x01' }, 'invalid_payload'],
    ['routes the gas fee somewhere other than the paymaster', { gasTo: OTHER }, 'invalid_payload'],
    ['pays the gas fee in another token', { gasToken: OTHER }, 'invalid_payload'],
    ['claims a userOpHash that is not the operation\'s', { userOpHash: '0x' + 'de'.repeat(32) }, 'invalid_payload'],
    ['moves its deadline off the signed nonce lane', { laneValidUntil: NOW + 30 }, 'invalid_payload'],
    ['has passed its deadline', { validUntil: NOW - 1 }, 'payment_expired'],
    ['sets a deadline beyond the window', { validUntil: NOW + 400 }, 'invalid_payment_requirements']
  ];
  for (const [what, o, reason] of refusals) {
    await t('refused locally, nothing sent: a user operation that ' + what, async () => {
      const { payment } = makePayment(o);
      const m = mock();
      const s = await settle(payment, m, env());
      assert.strictEqual(s.ok, false);
      assert.strictEqual(s.reason, reason, JSON.stringify(s));
      assert.strictEqual(s.charged, false);
      assert.strictEqual(m.facilitatorCalls().length, 0, 'the facilitator was never asked');
    });
  }
  await t('refused locally: the accepted requirements differ from ours (payTo swapped in accepted)', async () => {
    const { payment } = makePayment({ accepted: { payTo: OTHER } });
    const m = mock();
    const s = await settle(payment, m, env());
    assert.strictEqual(s.reason, 'payto_mismatch');
    assert.strictEqual(m.facilitatorCalls().length, 0);
  });
  await t('switched off: incentiv-userop is refused with the old answer, nothing sent', async () => {
    const { payment } = makePayment();
    const m = mock();
    const s = await settle(payment, m, env({ INCENTIV_USEROP_ENABLED: 'false' }));
    assert.strictEqual(s.reason, 'scheme_not_offered');
    assert.strictEqual(s.charged, false);
    assert.strictEqual(m.facilitatorCalls().length, 0);
  });

  // ---------- the facilitator's word alone never delivers ----------
  await t('facilitator says success, chain says the operation REVERTED: nothing delivered, never "nothing charged"', async () => {
    const { payment, hash } = makePayment();
    const m = mock({ rpc: { receipt: () => receipt(hash, { success: false }) } });
    const s = await settle(payment, m, env());
    assert.strictEqual(s.ok, false);
    assert.strictEqual(s.reason, 'userop_reverted_on_chain');
    assert.notStrictEqual(s.charged, false);
  });
  await t('facilitator says success, chain shows a SMALLER transfer: nothing delivered, critical, owed to the submitter', async () => {
    const { payment, hash } = makePayment();
    const m = mock({ rpc: { receipt: () => receipt(hash, { transferAmount: ATOMIC - 1n }) } });
    const s = await settle(payment, m, env());
    assert.strictEqual(s.ok, false);
    assert.strictEqual(s.critical, true);
    assert.strictEqual(s.reason, 'incentiv_userop_chain_mismatch');
    assert.strictEqual(s.owe, true);
  });
  await t('facilitator says success, but the only matching transfer belongs to ANOTHER operation in the bundle: not delivered', async () => {
    const { payment, hash } = makePayment();
    const m = mock({ rpc: { receipt: () => receipt(hash, { payBeforePrev: true }) } });
    const s = await settle(payment, m, env());
    assert.strictEqual(s.ok, false);
    assert.strictEqual(s.reason, 'incentiv_userop_chain_mismatch');
  });
  await t('facilitator says success, transfer goes to someone else: not delivered', async () => {
    const { payment, hash } = makePayment();
    const m = mock({ rpc: { receipt: () => receipt(hash, { transferTo: OTHER }) } });
    const s = await settle(payment, m, env());
    assert.strictEqual(s.ok, false);
    assert.strictEqual(s.critical, true);
  });
  await t('facilitator says success, bundle tx failed: not delivered', async () => {
    const { payment, hash } = makePayment();
    const m = mock({ rpc: { receipt: () => receipt(hash, { txStatus: '0x0' }) } });
    const s = await settle(payment, m, env());
    assert.strictEqual(s.ok, false);
  });

  // ---------- lost answers resolve from the chain, credited only with the settle ticket ----------
  await t('success answer but the RPC has no receipt yet: uncertain with a ticket; re-send with the ticket delivers once the chain shows it', async () => {
    const { payment, hash } = makePayment();
    let visible = false;
    const m = mock({ rpc: { receipt: () => (visible ? receipt(hash) : null), logs: () => (visible ? [{ transactionHash: BUNDLE, removed: false }] : []) } });
    const e = env();
    const s1 = await settle(payment, m, e);
    assert.strictEqual(s1.ok, false);
    assert.strictEqual(s1.charged, 'unknown');
    assert.ok(/^[0-9a-f]{32}$/.test(s1.ticket), 'the first answer carries a settle ticket');
    visible = true;
    const settlesBefore = m.calls.filter((c) => c.url.endsWith('/settle')).length;
    const s2 = await settle(payment, m, e, { ticket: s1.ticket });
    assert.strictEqual(s2.ok, true, JSON.stringify(s2));
    assert.strictEqual(s2.txHash, hash);
    const stranger = await settle(payment, m, e, { ticket: null });
    assert.strictEqual(stranger.ok, false, 'a re-send without the ticket is never credited');
    assert.ok(m.calls.filter((c) => c.url.endsWith('/settle')).length <= settlesBefore + 1, 'never settled twice');
  });
  await t('settle connection lost: re-send with the ticket after the deadline finds the operation by searching EntryPoint logs', async () => {
    const { payment, hash } = makePayment();
    const m = mock({ settle: () => new Error('socket hang up'), rpc: { receipt: () => receipt(hash), logs: (b) => (b.params[0].topics[1] === hash ? [{ transactionHash: BUNDLE, removed: false }] : []) } });
    const e = env();
    const s1 = await settle(payment, m, e);
    assert.strictEqual(s1.ok, false);
    assert.strictEqual(s1.charged, 'unknown');
    const late = await inc.settle(payment, { priceUsd: PRICE_USD, bind: 'task|{}', ticket: s1.ticket }, { nowS: NOW + 1000, request: m.request }, e);
    assert.strictEqual(late.ok, true, JSON.stringify(late));
    assert.strictEqual(late.bundleTx, BUNDLE);
    assert.ok(m.calls.some((c) => c.body && c.body.method === 'eth_getLogs' && c.body.params[0].address === EP), 'searched the EntryPoint');
  });
  await t('a stranger replaying a user operation another request already submitted is never credited', async () => {
    const { payment, hash } = makePayment();
    const m = mock({ rpc: { receipt: () => receipt(hash) } });
    const e = env();
    const first = await settle(payment, m, e);
    assert.strictEqual(first.ok, true);
    const replay = await settle(payment, m, e, { bind: 'other-task|{}' });
    assert.strictEqual(replay.ok, false);
    assert.strictEqual(replay.error, 'payment_already_settled');
  });
  // ---------- adversarial calldata (review: offset smuggling, length mismatch, non-canonical encodings) ----------
  const canonical = makePayment().payment.payload.userOperation.callData;
  const sel = canonical.slice(0, 10);
  await t('adversarial: trailing bytes after a canonical executeBatch are refused (non-canonical)', async () => {
    const { payment } = makePayment({ mutate: (cd) => cd + '00'.repeat(32) });
    const m = mock(); const s = await settle(payment, m, env());
    assert.strictEqual(s.reason, 'invalid_payload'); assert.strictEqual(m.facilitatorCalls().length, 0);
  });
  await t('adversarial: arrays of different lengths (dest 2, value 1) are refused', async () => {
    const body = encodeAbiParameters([{ type: 'address[]' }, { type: 'uint256[]' }, { type: 'bytes[]' }], [[USDC, USDC], [0n], [xfer(PM, 1n), xfer(PAYTO, ATOMIC)]]);
    const { payment } = makePayment({ rawCallData: sel + body.slice(2) });
    const m = mock(); const s = await settle(payment, m, env());
    assert.strictEqual(s.ok, false); assert.strictEqual(s.charged, false); assert.strictEqual(m.facilitatorCalls().length, 0);
  });
  await t('adversarial: smuggled offset (head points the func array at a second, different payload) is refused', async () => {
    // Same args encoded canonically, then the third head word re-pointed past an appended forged bytes[] that pays OTHER.
    const forged = encodeAbiParameters([{ type: 'bytes[]' }], [[xfer(PM, 26000n), xfer(OTHER, ATOMIC)]]).slice(2 + 64);   // the bytes[] tail without its own head
    const tail = canonical.slice(10);
    const newOffset = (tail.length / 2).toString(16).padStart(64, '0');
    const smuggled = sel + tail.slice(0, 128) + newOffset + tail.slice(192) + forged;
    const { payment } = makePayment({ rawCallData: smuggled });
    const m = mock(); const s = await settle(payment, m, env());
    assert.strictEqual(s.ok, false); assert.strictEqual(s.charged, false); assert.strictEqual(m.facilitatorCalls().length, 0);
  });
  await t('property: 300 random byte mutations of the callData never deliver unless the payment call is still exactly USDC transfer(payTo, price)', async () => {
    let seed = 0x1234567;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    const { decodeFunctionData } = require('viem');
    let delivered = 0, refused = 0;
    for (let i = 0; i < 300; i++) {
      const pos = 10 + 2 * (rnd() % ((canonical.length - 10) / 2));
      const byte = (rnd() % 256).toString(16).padStart(2, '0');
      const mutated = canonical.slice(0, pos) + byte + canonical.slice(pos + 2);
      const { payment, hash } = makePayment({ rawCallData: mutated });
      const m = mock({ rpc: { receipt: () => receipt(hash) } });
      const s = await settle(payment, m, env());
      if (s.ok) {
        delivered++;
        const d = decodeFunctionData({ abi: account, data: mutated });
        const pay = decodeFunctionData({ abi: erc20, data: d.args[2][d.args[2].length - 1] });
        assert.strictEqual(d.args[0][d.args[0].length - 1].toLowerCase(), USDC.toLowerCase(), 'delivered with a different token at byte ' + pos);
        assert.strictEqual(pay.args[0].toLowerCase(), PAYTO, 'delivered with a different recipient at byte ' + pos);
        assert.strictEqual(pay.args[1], ATOMIC, 'delivered with a different amount at byte ' + pos);
      } else refused++;
    }
    assert.strictEqual(delivered + refused, 300);
    assert.ok(refused > 0);
  });

  await t('paymentIdOf a user operation is the recomputed hash, never the payer\'s claimed one', async () => {
    const { payment, hash } = makePayment({ userOpHash: '0x' + 'de'.repeat(32) });
    assert.strictEqual(inc.paymentIdOf(payment), hash);
  });

  console.log(`\n${n} passed, ${failed} failed`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* temp */ }
  process.exitCode = failed ? 1 : 0;
})();
