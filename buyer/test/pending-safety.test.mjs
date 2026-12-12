// Review 1211d fixes. I-1: once a payment header has been sent, a charged:false answer clears the pending purchase only
// on the very first send (no ticket held) and only when the refusal is not retryable; a re-send never clears on it.
// M-1: an exclusive lock file around check-prior-state -> sign -> persist (fail closed when it stays held).
// M-2: abandon() clears an entry only when the rail no longer answers "unknown" for it. M-3: INCENTIV_BUYER_STATE_FILE.
// Loopback mocks and the test signer only (no key, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buy, abandon, parseArgs, pendingFor, stateFileOf, BuyerRefusal } from '../lib.mjs';
import { startRpc, option } from './mock.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SIGNER = path.join(here, 'fixtures', 'signer.mjs');
const TICKET = '3c'.repeat(16);
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + s.address().port)));
const scratch = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'incentiv-buyer-safety-')), 'pending.json');

async function rail(plan) {
  const st = { paid: [], unpaid: 0 };
  const s = http.createServer((req, res) => {
    const sig = req.headers['payment-signature'];
    res.setHeader('content-type', 'application/json');
    if (!sig) { st.unpaid++; res.statusCode = 402; return res.end(JSON.stringify({ x402Version: 2, accepts: [option()] })); }
    st.paid.push({ sig, ticket: req.headers['x-settle-ticket'] || null });
    const a = plan(st.paid.length - 1, st.paid[st.paid.length - 1]);
    res.statusCode = a.status; for (const [k, v] of Object.entries(a.headers || {})) res.setHeader(k, v);
    res.end(JSON.stringify(a.body));
  });
  return { url: (await listen(s)) + '/task', st, close: () => new Promise((r) => s.close(r)) };
}
const uncertain = (ra) => ({ status: 503, headers: ra === undefined ? {} : { 'retry-after': String(ra) }, body: { error: 'incentiv_unavailable', charged: 'unknown', retryable: true, settle_ticket: TICKET, tx_hash: '0x' + 'cd'.repeat(32) } });
const ledgerDown = { status: 503, headers: { 'retry-after': '300' }, body: { error: 'ledger_unavailable', charged: false } };
const rateLimited = (ra) => ({ status: 429, headers: { 'retry-after': String(ra) }, body: { error: 'rate_limited', charged: false } });
const ok = { status: 200, body: { ok: true } };
const opts = (r, c, file, extra) => ({ url: r.url, maxUsdc: '0.01', rpcUrl: c.url, env: { INCENTIV_BUYER_SIGNER_MODULE: SIGNER }, stateFile: file, sleep: async () => {}, ...(extra || {}) });

// ---------------- I-1 ----------------
test('I-1 a resumed re-send answered charged:false (503 ledger_unavailable) stays pending with its ticket; the next run re-sends, one signature', async () => {
  const r = await rail((n) => (n === 0 ? uncertain() : n === 1 ? ledgerDown : ok));
  const c = await startRpc(); const file = scratch(); globalThis.__signCalls = [];
  try {
    await buy(opts(r, c, file, { resends: 0 }));
    const second = await buy(opts(r, c, file));
    assert.equal(second.status, 503); assert.equal(second.pending, true);
    assert.equal(pendingFor(opts(r, c, file)).has_ticket, true, 'ticket kept');
    const third = await buy(opts(r, c, file));
    assert.equal(third.status, 200); assert.equal(third.pending, false);
    assert.equal(r.st.paid[2].sig, r.st.paid[0].sig); assert.equal(r.st.paid[2].ticket, TICKET);
    assert.equal(globalThis.__signCalls.length, 1); assert.ok(!fs.existsSync(file));
  } finally { await r.close(); await c.close(); }
});

test('I-1 in one run: a ticketed re-send answered 429 charged:false stops the run pending (not re-sent in-run); the next run re-sends with the ticket and only the 200 clears it', async () => {
  const r = await rail((n) => (n === 0 ? uncertain(1) : n === 1 ? rateLimited(1) : ok));
  const c = await startRpc(); const file = scratch(); globalThis.__signCalls = [];
  try {
    const out = await buy(opts(r, c, file));
    assert.equal(out.status, 429); assert.equal(out.resends, 1); assert.equal(out.pending, true);
    assert.equal(r.st.paid.length, 2);
    const next = await buy(opts(r, c, file));
    assert.equal(next.status, 200); assert.equal(next.pending, false);
    assert.equal(r.st.paid[2].ticket, TICKET, 'ticket survived the charged:false answer');
    assert.equal(globalThis.__signCalls.length, 1); assert.ok(!fs.existsSync(file));
  } finally { await r.close(); await c.close(); }
});

test('I-1 in one run: a 429 charged:false re-send with no further re-sends allowed leaves the purchase pending', async () => {
  const r = await rail((n) => (n === 0 ? uncertain(1) : rateLimited(1)));
  const c = await startRpc(); const file = scratch(); globalThis.__signCalls = [];
  try {
    const out = await buy(opts(r, c, file, { resends: 1 }));
    assert.equal(out.status, 429); assert.equal(out.pending, true);
    assert.ok(pendingFor(opts(r, c, file)).has_ticket);
  } finally { await r.close(); await c.close(); }
});

for (const [label, answer] of [
  ['503 + Retry-After', ledgerDown],
  ['429 rate_limited', rateLimited(300)],
  ['retryable:true body, no Retry-After', { status: 400, body: { error: 'x', charged: false, retryable: true } }],
  ['5xx without Retry-After', { status: 502, body: { error: 'bad_gateway', charged: false } }]
]) {
  test(`I-1 the first send answered with a RETRYABLE charged:false (${label}) stays pending; the next run re-sends, never re-signs`, async () => {
    const r = await rail((n) => (n === 0 ? answer : ok));
    const c = await startRpc(); const file = scratch(); globalThis.__signCalls = [];
    try {
      const first = await buy(opts(r, c, file, { resends: 0 }));
      assert.equal(first.pending, true); assert.ok(pendingFor(opts(r, c, file)));
      const second = await buy(opts(r, c, file));
      assert.equal(second.status, 200); assert.equal(r.st.paid[1].sig, r.st.paid[0].sig);
      assert.equal(globalThis.__signCalls.length, 1);
    } finally { await r.close(); await c.close(); }
  });
}

test('I-1 the first send answered with a NON-retryable charged:false (402 payment_not_verified) clears the purchase', async () => {
  const r = await rail(() => ({ status: 402, body: { error: 'payment_not_verified', charged: false } }));
  const c = await startRpc(); const file = scratch();
  try {
    const out = await buy(opts(r, c, file));
    assert.equal(out.pending, false); assert.ok(!fs.existsSync(file));
  } finally { await r.close(); await c.close(); }
});

test('I-1 a resumed re-send answered with a NON-retryable charged:false still stays pending (a re-send never clears on charged:false)', async () => {
  const r = await rail((n) => (n === 0 ? uncertain() : { status: 402, body: { error: 'payment_not_verified', charged: false } }));
  const c = await startRpc(); const file = scratch(); globalThis.__signCalls = [];
  try {
    await buy(opts(r, c, file, { resends: 0 }));
    const second = await buy(opts(r, c, file));
    assert.equal(second.pending, true); assert.ok(pendingFor(opts(r, c, file)).has_ticket);
    await buy(opts(r, c, file));
    assert.equal(globalThis.__signCalls.length, 1);
  } finally { await r.close(); await c.close(); }
});

// ---------------- M-1 ----------------
test('M-1 a held lock file: refused fail-closed (state_locked) before anything is fetched or signed; the foreign lock is left in place', async () => {
  const r = await rail(() => ok); const c = await startRpc(); const file = scratch(); globalThis.__signCalls = [];
  try {
    fs.writeFileSync(file + '.lock', '{"pid":1}');
    await assert.rejects(buy(opts(r, c, file, { lockWaitMs: 100 })), (e) => e instanceof BuyerRefusal && e.code === 'state_locked');
    assert.equal(r.st.paid.length + r.st.unpaid, 0); assert.equal(globalThis.__signCalls.length, 0);
    assert.equal(fs.readFileSync(file + '.lock', 'utf8'), '{"pid":1}');
  } finally { await r.close(); await c.close(); }
});

test('M-1 two concurrent runs on one route: one signature; the second re-sends the first one\'s payment', async () => {
  const r = await rail(() => uncertain());
  const c = await startRpc(); const file = scratch(); globalThis.__signCalls = [];
  try {
    const [a, b] = await Promise.all([buy(opts(r, c, file, { resends: 0 })), buy(opts(r, c, file, { resends: 0 }))]);
    assert.equal(globalThis.__signCalls.length, 1);
    assert.equal(r.st.paid.length, 2); assert.equal(r.st.paid[1].sig, r.st.paid[0].sig);
    assert.equal([a.resumed, b.resumed].filter(Boolean).length, 1);
    assert.ok(!fs.existsSync(file + '.lock'), 'lock released');
  } finally { await r.close(); await c.close(); }
});

test('M-1 the lock is released on every exit: a refusal before signing, a dry run and a delivered purchase leave no lock file', async () => {
  const r = await rail(() => ok); const c = await startRpc(); const file = scratch();
  try {
    await assert.rejects(buy(opts(r, c, file, { env: {} })), (e) => e.code === 'signer_module_required');
    assert.ok(!fs.existsSync(file + '.lock'));
    await buy(opts(r, c, file, { dryRun: true }));
    assert.ok(!fs.existsSync(file + '.lock'));
    assert.equal((await buy(opts(r, c, file))).status, 200);
    assert.ok(!fs.existsSync(file + '.lock'));
  } finally { await r.close(); await c.close(); }
});

// ---------------- M-2 ----------------
for (const [label, answer, reason] of [
  ['409 already_delivered', { status: 409, body: { error: 'already_delivered', charged: 'unknown' } }, 'already_delivered'],
  ['409 settlement_stalled retryable:false', { status: 409, body: { error: 'settlement_stalled', retryable: false, charged: 'unknown' } }, 'settlement_stalled'],
  ['402 settlement_ticket_required', { status: 402, body: { error: 'settlement_ticket_required', charged: 'unknown' } }, 'settlement_ticket_required'],
  ['200 delivered', ok, 'delivered']
]) {
  test(`M-2 abandon clears the entry when the rail answers ${label}; never signs`, async () => {
    const r = await rail((n) => (n === 0 ? uncertain() : answer));
    const c = await startRpc(); const file = scratch(); globalThis.__signCalls = [];
    try {
      await buy(opts(r, c, file, { resends: 0 }));
      const out = await abandon({ url: r.url, stateFile: file });
      assert.equal(out.cleared, true); assert.equal(out.reason, reason); assert.equal(out.status, answer.status);
      assert.equal(r.st.paid[1].sig, r.st.paid[0].sig); assert.equal(r.st.paid[1].ticket, TICKET);
      assert.equal(pendingFor(opts(r, c, file)), null); assert.equal(globalThis.__signCalls.length, 1);
      assert.ok(!fs.existsSync(file + '.lock'));
    } finally { await r.close(); await c.close(); }
  });
}

for (const [label, answer] of [
  ['503 charged:unknown', uncertain(30)],
  ['409 settlement_stalled retryable:true', { status: 409, body: { error: 'settlement_stalled', retryable: true, charged: 'unknown' } }],
  ['409 settlement_in_progress', { status: 409, body: { error: 'settlement_in_progress', retryable: true, charged: 'unknown' } }],
  ['429 rate_limited charged:false', rateLimited(20)],
  ['503 ledger_unavailable charged:false', ledgerDown]
]) {
  test(`M-2 abandon is refused while the rail answers ${label}; the entry and its ticket stay`, async () => {
    const r = await rail((n) => (n === 0 ? uncertain() : answer));
    const c = await startRpc(); const file = scratch();
    try {
      await buy(opts(r, c, file, { resends: 0 }));
      await assert.rejects(abandon({ url: r.url, stateFile: file }), (e) => e instanceof BuyerRefusal && e.code === 'abandon_refused');
      assert.ok(pendingFor(opts(r, c, file)).has_ticket);
      assert.ok(!fs.existsSync(file + '.lock'));
    } finally { await r.close(); await c.close(); }
  });
}

test('M-2 abandon with nothing pending sends nothing (nothing_to_abandon); parseArgs reads --abandon <url>', async () => {
  const r = await rail(() => ok); const file = scratch();
  try {
    await assert.rejects(abandon({ url: r.url, stateFile: file }), (e) => e.code === 'nothing_to_abandon');
    assert.equal(r.st.paid.length + r.st.unpaid, 0);
  } finally { await r.close(); }
  const a = parseArgs(['--abandon', 'https://x.test/p', '--method', 'POST', '--data', '{}']);
  assert.equal(a.abandon, true); assert.equal(a.url, 'https://x.test/p'); assert.equal(a.method, 'POST');
  assert.throws(() => parseArgs(['--abandon', 'https://x.test/p', 'https://y.test/']), /unexpected argument/);
  assert.throws(() => parseArgs(['--abandon', 'https://x.test/p', '--dry-run']), /--abandon/);
});

test('M-2 buy.mjs --abandon: exit 0 when cleared, exit 2 (REFUSED abandon_refused) while unknown; ticket never printed', async () => {
  let answer = uncertain(30);
  const r = await rail((n) => (n === 0 ? uncertain() : answer));
  const c = await startRpc(); const file = scratch();
  const run = () => new Promise((resolve) => {
    const ch = spawn(process.execPath, [path.join(here, '..', 'buy.mjs'), '--abandon', r.url], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, INCENTIV_BUYER_STATE_FILE: file } });
    let o = ''; ch.stdout.on('data', (d) => { o += d; }); ch.stderr.on('data', (d) => { o += d; }); ch.on('exit', (code) => resolve({ code, o }));
  });
  try {
    await buy(opts(r, c, file, { resends: 0 }));
    const refused = await run();
    assert.equal(refused.code, 2, refused.o); assert.match(refused.o, /REFUSED abandon_refused/); assert.ok(!refused.o.includes(TICKET));
    answer = { status: 409, body: { error: 'already_delivered', charged: 'unknown' } };
    const done = await run();
    assert.equal(done.code, 0, done.o); assert.match(done.o, /"cleared": true/); assert.ok(!done.o.includes(TICKET));
    assert.ok(!fs.existsSync(file));
  } finally { await r.close(); await c.close(); }
});

// ---------------- M-3 ----------------
test('M-3 INCENTIV_BUYER_STATE_FILE (process env) sets the default state path; an explicit stateFile or env param wins', () => {
  const prev = process.env.INCENTIV_BUYER_STATE_FILE;
  try {
    process.env.INCENTIV_BUYER_STATE_FILE = path.join(os.tmpdir(), 'x', 'p.json');
    assert.equal(stateFileOf({}, null), path.join(os.tmpdir(), 'x', 'p.json'));
    assert.equal(stateFileOf({ INCENTIV_BUYER_STATE_FILE: '/a.json' }, null), '/a.json');
    assert.equal(stateFileOf({}, '/b.json'), '/b.json');
    delete process.env.INCENTIV_BUYER_STATE_FILE;
    assert.equal(stateFileOf({}, null), path.join(os.homedir(), '.unykorn', 'incentiv-buyer', 'pending.json'));
  } finally { if (prev === undefined) delete process.env.INCENTIV_BUYER_STATE_FILE; else process.env.INCENTIV_BUYER_STATE_FILE = prev; }
});
