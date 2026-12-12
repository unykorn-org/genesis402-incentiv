// Review 1211c I-2: after an uncertain paid answer (settle_ticket), the buyer re-sends the SAME signed payment with
// X-SETTLE-TICKET, never signs a second payment for the same purchase (in one run or across runs), keeps the ticket in a
// mode-600 state file and never prints it. Loopback mocks and the test signer only (no key, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buy, BuyerRefusal, pendingFor, redactTicket } from '../lib.mjs';
import { startRpc, option } from './mock.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SIGNER = path.join(here, 'fixtures', 'signer.mjs');
const TICKET = '5a'.repeat(16);
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + s.address().port)));
const scratch = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'incentiv-buyer-ticket-')), 'pending.json');

// plan(n, req) -> { status, body, headers } for the n-th PAID request (0-based). Unpaid requests get the 402.
async function rail(plan) {
  const st = { paid: [], unpaid: 0 };
  const s = http.createServer((req, res) => {
    const sig = req.headers['payment-signature'];
    res.setHeader('content-type', 'application/json');
    if (!sig) { st.unpaid++; res.statusCode = 402; return res.end(JSON.stringify({ x402Version: 2, accepts: [option()] })); }
    st.paid.push({ sig, ticket: req.headers['x-settle-ticket'] || null });
    const a = plan(st.paid.length - 1, st.paid[st.paid.length - 1]);
    if (a === 'drop') return req.socket.destroy();
    res.statusCode = a.status; for (const [k, v] of Object.entries(a.headers || {})) res.setHeader(k, v);
    res.end(JSON.stringify(a.body));
  });
  return { url: (await listen(s)) + '/task', st, close: () => new Promise((r) => s.close(r)) };
}
const uncertain = (retryAfter) => ({ status: 503, headers: retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) },
  body: { error: 'incentiv_unavailable', charged: 'unknown', retryable: true, settle_ticket: TICKET, tx_hash: '0x' + 'cd'.repeat(32) } });
const ok = { status: 200, body: { ok: true, delivered: 'task-result' } };

test('I-2 in one run: uncertain 503 with Retry-After -> the same payment is re-sent with X-SETTLE-TICKET, one signature, state cleared', async () => {
  const r = await rail((n, p) => (n === 0 ? uncertain(2) : p.ticket === TICKET ? ok : uncertain(2)));
  const c = await startRpc(); const file = scratch(); const waits = [];
  globalThis.__signCalls = [];
  try {
    const out = await buy({ url: r.url, maxUsdc: '0.01', rpcUrl: c.url, env: { INCENTIV_BUYER_SIGNER_MODULE: SIGNER }, stateFile: file, sleep: async (ms) => { waits.push(ms); } });
    assert.equal(out.status, 200); assert.equal(out.pending, false); assert.equal(out.resends, 1);
    assert.equal(globalThis.__signCalls.length, 1);
    assert.equal(r.st.paid.length, 2); assert.equal(r.st.paid[1].sig, r.st.paid[0].sig); assert.equal(r.st.paid[1].ticket, TICKET);
    assert.deepEqual(waits, [2000], 'Retry-After honoured');
    assert.ok(!fs.existsSync(file), 'state removed once delivered');
  } finally { await r.close(); await c.close(); }
});

test('I-2 re-sends are bounded: a rail that stays uncertain gets at most `resends` re-sends, then the purchase is left pending', async () => {
  const r = await rail(() => uncertain(0));
  const c = await startRpc(); const file = scratch();
  globalThis.__signCalls = [];
  try {
    const out = await buy({ url: r.url, maxUsdc: '0.01', rpcUrl: c.url, env: { INCENTIV_BUYER_SIGNER_MODULE: SIGNER }, stateFile: file, resends: 2, sleep: async () => {} });
    assert.equal(out.status, 503); assert.equal(out.pending, true); assert.equal(out.pendingSaved, true);
    assert.equal(r.st.paid.length, 3); assert.ok(r.st.paid.every((p) => p.sig === r.st.paid[0].sig));
    assert.equal(globalThis.__signCalls.length, 1);
  } finally { await r.close(); await c.close(); }
});

test('I-2 Retry-After longer than maxWaitS: not waited out in-run; the next run resumes with the ticket and never signs again', async () => {
  const r = await rail((n, p) => (p.ticket === TICKET && n > 0 ? ok : uncertain(300)));
  const c = await startRpc(); const file = scratch();
  globalThis.__signCalls = [];
  try {
    const opts = { url: r.url, maxUsdc: '0.01', rpcUrl: c.url, env: { INCENTIV_BUYER_SIGNER_MODULE: SIGNER }, stateFile: file, sleep: async () => { throw new Error('must not wait 300 s'); } };
    const first = await buy(opts);
    assert.equal(first.status, 503); assert.equal(first.pending, true);
    const pend = pendingFor(opts);
    assert.equal(pend.has_ticket, true); assert.equal(pend.tx_hash, '0x' + 'cd'.repeat(32)); assert.ok(!JSON.stringify(pend).includes(TICKET), 'pendingFor never returns the ticket');
    assert.ok(fs.readFileSync(file, 'utf8').includes(TICKET), 'the ticket is kept in the state file');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const dry = await buy({ ...opts, dryRun: true });
    assert.equal(dry.dryRun, true); assert.ok(dry.pending && !JSON.stringify(dry).includes(TICKET));
    const unpaidBefore = r.st.unpaid;
    const second = await buy(opts);
    assert.equal(second.status, 200); assert.equal(second.resumed, true);
    assert.equal(r.st.unpaid, unpaidBefore, 'a resume goes straight to the re-send');
    assert.equal(globalThis.__signCalls.length, 1);
    assert.equal(r.st.paid[r.st.paid.length - 1].sig, r.st.paid[0].sig);
    assert.ok(!fs.existsSync(file));
  } finally { await r.close(); await c.close(); }
});

test('I-2 the answer to the payment is lost (connection dropped): a re-run re-sends the recorded payment, no second signature', async () => {
  const r = await rail((n) => (n === 0 ? 'drop' : ok));
  const c = await startRpc(); const file = scratch();
  globalThis.__signCalls = [];
  try {
    const opts = { url: r.url, maxUsdc: '0.01', rpcUrl: c.url, env: { INCENTIV_BUYER_SIGNER_MODULE: SIGNER }, stateFile: file };
    await assert.rejects(buy(opts));
    assert.ok(pendingFor(opts), 'the purchase was recorded before it was sent');
    const again = await buy(opts);
    assert.equal(again.status, 200); assert.equal(globalThis.__signCalls.length, 1); assert.equal(r.st.paid[1].sig, r.st.paid[0].sig);
  } finally { await r.close(); await c.close(); }
});

test('I-2 an answer that says charged:false clears the pending purchase (nothing moved); a later run may pay afresh', async () => {
  const r = await rail(() => ({ status: 402, body: { error: 'payment_not_verified', charged: false } }));
  const c = await startRpc(); const file = scratch();
  try {
    const out = await buy({ url: r.url, maxUsdc: '0.01', rpcUrl: c.url, env: { INCENTIV_BUYER_SIGNER_MODULE: SIGNER }, stateFile: file });
    assert.equal(out.status, 402); assert.equal(out.pending, false); assert.ok(!fs.existsSync(file));
  } finally { await r.close(); await c.close(); }
});

test('I-2 an unreadable state file refuses before anything is signed or sent; resumeOnly with nothing pending sends nothing', async () => {
  const r = await rail(() => ok);
  const c = await startRpc(); const file = scratch();
  globalThis.__signCalls = [];
  try {
    fs.writeFileSync(file, '{"half');
    await assert.rejects(buy({ url: r.url, maxUsdc: '0.01', rpcUrl: c.url, env: { INCENTIV_BUYER_SIGNER_MODULE: SIGNER }, stateFile: file }), (e) => e instanceof BuyerRefusal && e.code === 'state_unreadable');
    fs.unlinkSync(file);
    await assert.rejects(buy({ url: r.url, maxUsdc: '0.01', rpcUrl: c.url, env: {}, stateFile: file, resumeOnly: true }), (e) => e instanceof BuyerRefusal && e.code === 'nothing_to_resume');
    assert.equal(globalThis.__signCalls.length, 0); assert.equal(r.st.paid.length + r.st.unpaid, 0);
  } finally { await r.close(); await c.close(); }
});

test('I-2 buy.mjs prints status and body without the settle ticket (state path from INCENTIV_BUYER_STATE)', async () => {
  const r = await rail(() => uncertain());
  const c = await startRpc(); const file = scratch();
  try {
    const out = await new Promise((resolve) => {
      const ch = spawn(process.execPath, [path.join(here, '..', 'buy.mjs'), r.url, '--max-usdc', '0.01'], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        INCENTIV_BUYER_SIGNER_MODULE: SIGNER, INCENTIV_RPC_URL: c.url, INCENTIV_BUYER_STATE: file } });
      let o = ''; ch.stdout.on('data', (d) => { o += d; }); ch.stderr.on('data', (d) => { o += d; }); ch.on('exit', (code) => resolve({ code, o }));
    });
    assert.equal(out.code, 3, out.o);
    assert.match(out.o, /"status": 503/);
    assert.ok(!out.o.includes(TICKET), 'ticket printed');
    assert.match(out.o, /kept in the pending-purchase state file/);
    assert.ok(fs.readFileSync(file, 'utf8').includes(TICKET));
    assert.deepEqual(redactTicket({ a: 1 }), { a: 1 });
  } finally { await r.close(); await c.close(); }
});
