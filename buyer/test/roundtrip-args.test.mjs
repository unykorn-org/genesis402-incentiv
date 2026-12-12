// Review 1211 M-3 / M-4 at the round-trip script: argument refusals happen before anything touches a network, a key or
// a prompt. Spawns the real script with a dummy public address; it must stop at argument parsing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { buy } from '../lib.mjs';
import { startRpc, option } from './mock.mjs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '..', '..', 'scripts', 'incentiv-roundtrip.mjs');
const SIGNER = path.join(here, 'fixtures', 'signer.mjs');
const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 20000,
  env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, INCENTIV_BUYER_ADDRESS: '0x1111111111111111111111111111111111111111', INCENTIV_RPC_URL: 'http://127.0.0.1:9/never' } });

for (const [name, args, re] of [
  ['duplicate --pay-max-usdc', ['--url', 'https://x.invalid/t', '--pay-max-usdc', '0.01', '--pay-max-usdc', '5'], /duplicate option: --pay-max-usdc/],
  ['duplicate --url', ['--url', 'https://x.invalid/t', '--url', 'https://y.invalid/t'], /duplicate option: --url/],
  ['missing value', ['--url', 'https://x.invalid/t', '--pay-max-usdc'], /needs a value/],
  ['flag as value', ['--url', 'https://x.invalid/t', '--pay-max-usdc', '--dry-run'], /needs a value/],
  ['unknown flag', ['--url', 'https://x.invalid/t', '--max-usdc', '5'], /unknown option/],
  ['pay cap above the compiled ceiling', ['--url', 'https://x.invalid/t', '--pay-max-usdc', '0.02', '--dry-run'], /above the 0\.01 USDC cap/]
]) {
  test('M-3 round trip refuses ' + name + ' before any network call', () => {
    const r = run(args);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, re);
    assert.match(r.stderr, /STOPPED/);
    assert.doesNotMatch(r.stdout, /Incentiv: USDC/, 'no RPC read happened');
  });
}

test('M-4 the paying buy() call in the round trip carries the confirmed offer (expect)', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(src, /buy\(\{ \.\.\.common, dryRun: false, expect \}\)/);
  for (const k of ['payTo', 'amount', 'asset', 'network', 'scheme']) assert.match(src, new RegExp('const expect = \\{[^}]*\\b' + k + ':'));
});

// Review 1211c I-2: --resume re-sends the payment recorded by an earlier uncertain answer, with its settle ticket, signs
// nothing, and prints status and body without the ticket.
test('I-2 round trip --resume: nothing pending -> stops before any network call', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-resume-'));
  const r = spawnSync(process.execPath, [SCRIPT, '--url', 'https://x.invalid/t', '--resume'], { encoding: 'utf8', timeout: 20000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, INCENTIV_BUYER_ADDRESS: '0x1111111111111111111111111111111111111111', INCENTIV_RPC_URL: 'http://127.0.0.1:9/never', INCENTIV_BUYER_STATE: path.join(dir, 'p.json') } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /no pending purchase recorded/);
  assert.doesNotMatch(r.stdout, /Incentiv: USDC/);
});

test('I-2 round trip --resume: re-sends the recorded payment with X-SETTLE-TICKET, no signature, ticket never printed', async () => {
  const TICKET = '7c'.repeat(16);
  const seen = [];
  const srv = http.createServer((req, res) => {
    const sig = req.headers['payment-signature']; res.setHeader('content-type', 'application/json');
    if (!sig) { res.statusCode = 402; return res.end(JSON.stringify({ x402Version: 2, accepts: [option()] })); }
    seen.push({ sig, ticket: req.headers['x-settle-ticket'] || null });
    if (seen.length === 1) { res.statusCode = 503; return res.end(JSON.stringify({ error: 'incentiv_unavailable', charged: 'unknown', settle_ticket: TICKET, tx_hash: '0x' + 'ef'.repeat(32) })); }
    if (seen.length === 2) { res.statusCode = 503; return res.end(JSON.stringify({ error: 'incentiv_unavailable', charged: 'unknown', settle_ticket: TICKET })); }
    res.end(JSON.stringify({ ok: true, delivered: 'task-result' }));
  });
  const url = await new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok('http://127.0.0.1:' + srv.address().port + '/t')));
  const c = await startRpc();
  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rt-resume-')), 'p.json');
  globalThis.__signCalls = [];
  try {
    const first = await buy({ url, maxUsdc: '0.01', rpcUrl: c.url, env: { INCENTIV_BUYER_SIGNER_MODULE: SIGNER }, stateFile: state });
    assert.equal(first.status, 503); assert.equal(globalThis.__signCalls.length, 1);
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, INCENTIV_BUYER_ADDRESS: '0x1111111111111111111111111111111111111111', INCENTIV_RPC_URL: c.url, INCENTIV_BUYER_STATE: state };
    const runAsync = () => new Promise((ok) => { const ch = spawn(process.execPath, [SCRIPT, '--url', url, '--resume'], { env }); let o = '', e = ''; ch.stdout.on('data', (d) => { o += d; }); ch.stderr.on('data', (d) => { e += d; }); ch.on('exit', (code) => ok({ code, o, e })); });
    const a = await runAsync();                    // still uncertain: printed without the ticket, left pending
    assert.equal(a.code, 3, a.o + a.e); assert.match(a.o, /HTTP 503/); assert.match(a.o, /PENDING/); assert.ok(!(a.o + a.e).includes(TICKET), 'ticket printed');
    const b = await runAsync();                    // delivered
    assert.equal(b.code, 0, b.o + b.e); assert.match(b.o, /HTTP 200/); assert.ok(!(b.o + b.e).includes(TICKET));
    assert.equal(seen.length, 3); assert.ok(seen.every((x) => x.sig === seen[0].sig)); assert.equal(seen[1].ticket, TICKET); assert.equal(seen[2].ticket, TICKET);
    assert.equal(globalThis.__signCalls.length, 1);
    assert.ok(!fs.existsSync(state));
  } finally { await new Promise((ok) => srv.close(ok)); await c.close(); }
});
