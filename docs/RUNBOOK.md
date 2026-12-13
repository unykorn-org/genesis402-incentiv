# Incentiv USDC lane: runbook

Status of this lane: LIVE on `twin.unykorn.org` (`incentiv-eoa-tx`, `375/380` routes offering `eip155:24101`). `incentiv-userop` (smart accounts, gas in USDC via paymaster) is built and tested behind `INCENTIV_USEROP_ENABLED=true` — see [USEROP-AND-BAZAAR-ACTIVATION.md](USEROP-AND-BAZAAR-ACTIVATION.md).

## What it does
When `INCENTIV_ENABLED=true`, the 402 challenge also offers one option on `eip155:24101`: `incentiv-eoa-tx`, priced like every other lane (USDC, 6 decimals), paid to `INCENTIV_PAYTO`. The buyer needs `@incentiv/x402` (stock x402 clients cannot pay these schemes). The rail checks the payment itself, then asks the Incentiv facilitator to `/verify` and `/settle`. It delivers only after a clean `success:true` whose `network`, `amount` and `payer` are all present and match the quote and whose `transaction` equals keccak256 of the payer's signed transaction, and writes one receipt per settled transaction through the same ledger as every other lane.

## Config (rail host environment)
| Variable | Meaning |
|---|---|
| `INCENTIV_ENABLED` | exactly `true` turns it on. Unset or anything else = off, rail behaves exactly as before. |
| `INCENTIV_PAYTO` | the Incentiv address that receives USDC. No default. Unset or malformed = the lane is not advertised. |
| `INCENTIV_FACILITATOR_URL` | default `https://x402.incentiv.io`. https only. |
| `INCENTIV_USDC_ADDRESS` | default `0x16e43840d8D79896A389a3De85aB0B0210C05685`. Change only if Incentiv publishes a different one. |
| `INCENTIV_RPC_URL` | REQUIRED (second review R2-3, 2026-12-11). Use `https://rpc.incentiv.io` (GROUND-TRUTH). https only. Unset = the lane is not ready (`incentiv_rpc_unset` in `/health`) and is absent from the 402. A payment whose settle outcome was unknown (lost answer, `already_settled`) is delivered only after `eth_getTransactionReceipt` for keccak256(signed tx) shows status `0x1`, that same `transactionHash`, and a USDC transfer from the payer to `INCENTIV_PAYTO` for at least the quote. The facilitator's word alone never delivers, including for a payment the rail earlier recorded as `failed/tx_reverted`. |
| `GENESIS402_INCENTIV_PENDING` | pending-settle store. Default: beside the owed ledger (`data/owed.incentiv-pending.json`). Each payment is recorded here before `/settle` is called. Not a receipt log. Writes take an exclusive `<file>.lock`, then write a temp file and rename it, so two processes cannot lose a record. Resolved records (`settled`, `failed`) are pruned after 30 days or beyond 5000 records, oldest first; `sending`, `unknown` and `disputed` are never pruned. |

The receiving address must be an address Kevan controls and can sign for on Incentiv (an EOA works for the same key as an EVM address). Choose and confirm it before turning the flag on. The payTo is a public value; it is not a secret.

`incentiv-userop` is NOT offered (review I-4, 2026-12-11): a user operation's `callData` is a smart-account call whose shape GROUND-TRUTH does not document, so the rail cannot check token, recipient and amount itself. Such payments are refused with 402 `scheme_not_offered` before the facilitator is asked.

## Before turning it on (read-only)
1. `node scripts/incentiv-check.mjs <INCENTIV_PAYTO>`: facilitator health ok, `incentiv-eoa-tx` listed, chain id 24101, USDC symbol `USDC`, decimals 6.
2. Tests: from `packages/fth-x402-site`, `node _ops_incentiv_test.cjs` and `node _ops_incentiv_http_test.cjs` (need `viem` and `xrpl` resolvable; run from a checkout with `npm ci` done).

## Turn on
1. Back up the rail's current environment file (copy, do not print it).
2. Add the lines `INCENTIV_ENABLED=true`, `INCENTIV_PAYTO=<address>`, `INCENTIV_RPC_URL=https://rpc.incentiv.io`, optionally the facilitator URL.
3. Restart the task server the usual way (this rail uses a zero-downtime restart; follow `.forge/task-17-report-zero-downtime.md`).
4. Check the served result, not the repo: `GET /health` lists `incentiv:usdc` under `lanes` and `payable_lanes`; an unpaid `POST` to a paid task returns a 402 whose `accepts[]` has the one `eip155:24101` option (`incentiv-eoa-tx`) with your payTo. Readiness is cached up to 60 s.

## The one paid test call (Kevan's yes needed: it moves real USDC)
1. A wallet with a little USDC and CENT on Incentiv (USDC can be bridged in at https://bridge.incentiv.io; CENT is the gas token; about 2 CENT per EOA payment per Incentiv's docs of 2026-11-19).
2. Use `@incentiv/x402` on a throwaway client machine (not the rail host): `@x402/fetch` wrapped with the `incentiv-eoa-tx` client scheme, pointed at the cheapest paid task. See https://x402.incentiv.io/docs/buyers .
3. Expect: HTTP 200 with a receipt whose `rail` is `incentiv:usdc` and a `tx_hash` visible on https://explorer.incentiv.io/ ; the payTo balance rises by exactly the quoted amount (`node scripts/incentiv-check.mjs <payTo>`).
4. Re-send the same payment: expect 409 `tx_hash_already_consumed` (the facilitator answers `already_settled`, the rail confirms the receipt on chain and resolves it to the same tx hash, the ledger refuses), no second delivery, no second receipt.
5. Record it in war-room RECORDS.md with the tx hash and receipt id.

## Rollback
Set `INCENTIV_ENABLED=false` (or remove the line) and restart. The 402 returns to its previous shape; `eip155:24101` payments get the old `unknown_network` 400. Funds already received stay at `INCENTIV_PAYTO`. No data migration; the ledger rows with rail `incentiv:usdc` are history and stay.

## What happens when things fail
- Every refusal carries `charged`: `false` only when nothing of the payment was broadcast; `"unknown"` whenever money may have moved.
- Facilitator down or answering oddly before `/settle`: 503, `charged:false`. The lane drops out of the 402 within about a minute, and `settleExact` refuses a lane readiness does not call payable.
- Answer lost after `/settle` was called (timeout, reset, crash, `settle_timeout`, `already_settling`): 503, `charged:"unknown"`, the pending record says `unknown`. The buyer re-sends the same payment; the rail goes straight to `/settle`, gets `already_settled`, confirms on chain, and delivers once on keccak256(signed tx). Chain shows a revert: 402, `charged:false`. Chain has no receipt yet, RPC down, or a receipt without a matching `transactionHash`: 503 again, `charged:"unknown"`.
- Pending store cannot be written while the rail's record (or `/verify` saying `already_settled`/`nonce_used`) shows the payment may already be on chain: `/settle` is not called; 503, `charged:"unknown"`, critical alert, owed record written and its ticket handed out. With no such sign: 503, `charged:false`.
- Pending store file corrupt or unreadable: an error state, never read as "no record". The lane drops out of the 402 (`incentiv_pending_store_corrupt`), the file is left untouched as evidence, `/settle` is never called, and any payment presented gets `charged:"unknown"` (owed record when `/verify` says it may already be settled). Repair: move the file aside (keep it), reconcile its entries by hand against the chain, restart.
- Lane not payable (facilitator degraded, RPC unset) when a buyer re-sends a payment the pending store shows as possibly on chain: 503 `lane_unavailable` with `charged:"unknown"` and the tx hash, not "Nothing was charged".
- Facilitator says success but the answer is incomplete or does not match (no hash, hash not the signed tx, network, amount or payer missing or different), or the chain shows a transfer that does not match: nothing delivered, critical alert, `charged:"unknown"`, and an owed record is written and its ticket handed out.
- Paid but the task then fails: recorded as owed; the buyer redeems with the private owed ticket (same make-good as the other lanes).

## Moving received funds back to Base
Incentiv's docs name one official route: the Incentiv Bridge at https://bridge.incentiv.io, which lists USDC between Incentiv and Ethereum, Arbitrum, Base, Optimism and Polygon (https://incentiv.io/docs/Ecosystem/bridges, page dated 2026-09-17; routes "may change"). Not attempted, so fees, time and limits are UNVERIFIED. The transfer is signed by the payTo wallet (a vault wallet signs, never a browser: rules in CLAUDE.md), needs CENT for gas, and is a money movement that needs Kevan's yes each time. The facilitator never holds funds, so there is nothing to withdraw from it.

## Uptime caveat
The inference models behind the paid tasks run on a laptop (see the system map). Selling on a new chain does not change that: if the laptop sleeps, the rail answers 503 and sells nothing, on every lane including this one. A buyer who has already settled on Incentiv when the task fails is covered by the owed make-good, not by a refund on chain.

## Known limits
- Custom schemes: only clients with `@incentiv/x402` can pay. Stock `exact` clients cannot.
- Incentiv has no testnet: every test uses real USDC.
- A crash between facilitator settle success and the ledger claim: the pending record (written before `/settle`) and the re-send path above recover it; a buyer who never re-sends is found by an operator in the pending store (state `sending`/`unknown`). TESTED WITH MOCKS only.
- The public RPC is a single source for on-chain confirmation. If it lies or is down, unknown-outcome payments are not delivered (503) until it answers; it cannot cause a delivery without a matching USDC Transfer log in a receipt for the payer's own tx hash.
- A non-SPEC facilitator that reports one tx hash for two different payments now gets both refused as a hash mismatch (each with an owed record), not one delivered.
- Incentiv rate limits per address: 120 verify and 60 settle per minute.
