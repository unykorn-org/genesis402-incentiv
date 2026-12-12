#!/usr/bin/env node
import { buy, abandon, parseArgs, BuyerRefusal, redactTicket } from './lib.mjs';

try {
  const a = parseArgs(process.argv.slice(2));
  if (a.abandon) {
    // Review 1211d M-2: buy.mjs --abandon <url> [--method M] [--data JSON]. Re-sends the recorded payment once (nothing is
    // signed) and clears the pending entry only when the rail no longer answers "unknown" for it; otherwise REFUSED
    // abandon_refused (exit 2) and the entry stays. State path: INCENTIV_BUYER_STATE_FILE (or INCENTIV_BUYER_STATE).
    const out = await abandon({ url: a.url, method: a.method, data: a.data, env: process.env });
    console.log(JSON.stringify(out, null, 2));
    process.exitCode = 0;
  } else {
    const out = await buy({ ...a, rpcUrl: process.env.INCENTIV_RPC_URL || undefined, env: process.env });
    // Review 1211c I-2: the settle ticket stays in the pending-purchase state file (mode 600); it is never printed. A re-run
    // on the same route re-sends the same payment with it instead of paying again.
    console.log(JSON.stringify({ ...out, body: redactTicket(out.body) }, null, 2));
    // exitCode, not exit(): process.exit() while fetch sockets close trips a libuv assertion on Windows (seen 2026-12-11).
    process.exitCode = out.dryRun || (out.status >= 200 && out.status < 300) ? 0 : 3;
  }
} catch (e) {
  if (e instanceof BuyerRefusal) { console.error(`REFUSED ${e.code}: ${e.message}`); process.exitCode = 2; }
  else { console.error(`ERROR: ${e.message}`); process.exitCode = 1; }
}
