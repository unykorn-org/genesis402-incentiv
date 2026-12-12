# Incentiv lane: ground truth (read 2026-12-11)

Every Incentiv fact below carries its source and read date. Anything not confirmed is marked UNVERIFIED and is not hard-coded as fact.
Base of this branch: `fix/phase12-live-twin-metadata` @ 7fac12a (the newest rail branch on disk, 2026-12-09). UNVERIFIED which commit is live on the rail host.

## 1. Incentiv facts

| Claim | Status | Source (read 2026-12-11) |
|---|---|---|
| Chain id 24101, CAIP-2 `eip155:24101`, mainnet only, no testnet | CONFIRMED | https://x402.incentiv.io/docs/ ; `eth_chainId` on https://rpc.incentiv.io returned `0x5e25` = 24101 (scripts/incentiv-check.mjs) |
| Public RPC `https://rpc.incentiv.io` | CONFIRMED | https://x402.incentiv.io (overview page); answers `eth_chainId` |
| Gas token CENT (EOA pays gas in CENT; userop in USDC via paymaster or CENT) | CONFIRMED (docs); not measured here | https://x402.incentiv.io/docs/ (cost note dated 2026-11-19: about 2 CENT per EOA payment, about 0.03 USDC via paymaster, paymaster minimum 0.026 USDC) |
| USDC `0x16e43840d8D79896A389a3De85aB0B0210C05685`, 6 decimals | CONFIRMED | SPEC.md section 1 (below); on-chain `symbol()` = `USDC`, `name()` = `USD Coin`, `decimals()` = 6, code present, `totalSupply()` 35569854517 (scripts/incentiv-check.mjs, 2026-12-11 13:06Z) |
| That USDC is bridged, not Circle-native | CONFIRMED | https://incentiv.io/docs/Ecosystem/bridges (page dated 2026-09-17) lists it under "Bridged token contracts on Incentiv" |
| Payment does NOT use EIP-3009; stock `exact` is not supported; two schemes `incentiv-eoa-tx` and `incentiv-userop` | CONFIRMED | https://x402.incentiv.io/docs/ ; SPEC.md sections 3 and 4 |
| EOA scheme payload: `{signedTransaction}`, EIP-1559 tx, chainId 24101, `to`=USDC, value 0, data `transfer(payTo, amount)`, gas <= 120000, access list with one deadline-marker entry (`"x402"` + validUntil uint64 BE + 8 zero bytes) | CONFIRMED | SPEC.md 3.2 and 3.3 |
| Userop scheme payload: `{userOperation, userOpHash, paymentId, validUntil}`; `extra.entryPoint` = `0x3eC61c5633BBD7Afa9144C6610930489736a72d4` (ERC-4337 v0.7) | CONFIRMED | SPEC.md 1, 4.1, 4.2 |
| PaymentRequirements: `amount` atomic units and must equal exactly; `maxTimeoutSeconds` positive integer capped at 300 (120 recommended); deadline `validUntil` must be > now and <= now + min(maxTimeoutSeconds,300) + 5 | CONFIRMED | SPEC.md 2.1, 2.2 |
| Facilitator `https://x402.incentiv.io`: `GET /supported`, `POST /verify`, `POST /settle`, `GET /health` | CONFIRMED | https://x402.incentiv.io/docs/api ; live `GET /health` -> `200 {"status":"ok","rpc":"ok","bundler":"ok"}`; live `GET /supported` listed both schemes on `eip155:24101` |
| `/verify` and `/settle` body: `{x402Version:2, paymentPayload, paymentRequirements}`; `paymentPayload.accepted` must equal `paymentRequirements` | CONFIRMED | https://x402.incentiv.io/docs/api ; SPEC.md section 5 |
| `/verify` answers HTTP 200 `{isValid, payer?, invalidReason?, invalidMessage?}` for every payment outcome | CONFIRMED | SPEC.md section 5 |
| `/settle` answers HTTP 200 `{success, transaction, network, payer, amount}` or `{success:false, errorReason, errorMessage, payer, transaction:"", network}`; waits up to 60 s | CONFIRMED | https://x402.incentiv.io/docs/api |
| A payment is reported as success to at most one `/settle`; later calls get `already_settled` / `already_settling`; after `settle_timeout` / `settle_unrecorded` retry the SAME payload | CONFIRMED | SPEC.md 2.3 ; docs/api |
| Reason codes include `payment_expired, asset_mismatch, payto_mismatch, amount_mismatch, nonce_used, payer_busy, insufficient_funds, transfer_gate_*, simulation_failed, already_settled, already_settling, settle_timeout, settle_unrecorded, store_unavailable, tx_rejected, tx_reverted, userop_*` | CONFIRMED | https://x402.incentiv.io/docs/api |
| 400 `invalid_request` / `unsupported_scheme`; 429 `rate_limited` (defaults 120/min verify, 60/min settle per address); body limit 64 KB | CONFIRMED | https://x402.incentiv.io/docs/api |
| Facilitator holds no private key and charges no fee; the buyer pays gas on top | CONFIRMED | https://x402.incentiv.io/docs/ ; `/supported` returns `signers: {"eip155:24101": []}` |
| The chain does not enforce the deadline; the facilitator does. A signed, unsettled payment stays valid on chain until its nonce is used | CONFIRMED | SPEC.md 2.2 |
| TransferGate `0x66F51d740d0Ab781bc525B52d0d35D0585086Aa1` approves every transfer (`transfer_gate_*` reasons) | CONFIRMED (docs); effect on our recipient UNVERIFIED until the first paid test | SPEC.md section 1, 3.4 check 10 |
| Official bridge: `bridge.incentiv.io`; USDC routes between Incentiv and Ethereum, Arbitrum, Base, Optimism, Polygon | CONFIRMED (docs); no transfer attempted | https://incentiv.io/docs/Ecosystem/bridges (page dated 2026-09-17) |
| npm `@incentiv/x402` 0.2.1, MIT, Node >= 22.18.0, 288 downloads in 2026-12-04..10, maintainers `birua` and `incentiv-drn`, repo https://github.com/IncentivNetwork/incentiv-x402-public, no install scripts, deps `viem 2.58.10, tldts, express ^5.1.0, @x402/core 2.32.0, @x402/fetch, @x402/express, @x402/extensions` | CONFIRMED | https://registry.npmjs.org/@incentiv/x402 and https://api.npmjs.org/downloads/point/last-week/@incentiv/x402 (npmjs.com page itself returned 403) |
| `@x402/core` and `@x402/express` latest 2.34.0, Apache-2.0 | CONFIRMED | https://registry.npmjs.org/@x402/core/latest , .../@x402/express/latest |
| Whether Incentiv or its facilitator runs a testnet | CONFIRMED none | https://x402.incentiv.io/docs/ |
| Real-world reliability of the facilitator, its operator, and its uptime commitments | UNVERIFIED | no SLA found |

Full spec read: https://raw.githubusercontent.com/IncentivNetwork/incentiv-x402-public/main/docs/SPEC.md (46,775 bytes, 2026-12-11).

Correction to the brief: this rail pins `@x402/core` and `@x402/express` at `^0.0.1` (packages/fth-x402-site/package.json); the Incentiv docs use 2.x. We use neither on this path.

## 2. How the rail registers a network today (this branch, before the Incentiv change)

| Concern | Where |
|---|---|
| Base USDC address constant `0x8335...2913` | packages/fth-x402-site/_ops_rails.cjs:28 |
| Server-side price table (price is never read from the payer) | _ops_rails.cjs:14 |
| Receiving address (`PAY_TO_ADDRESS` or `EVM_TREASURY_ADDRESS`) | _ops_rails.cjs:35 |
| Lane readiness (what is payable right now), cached 60 s | _ops_rails.cjs:252 `readiness()` |
| 402 `accepts[]` builder: only lanes that are payable now | _ops_rails.cjs:304 `buildAccepts(r, priceUsd)` |
| Polygon/Solana entries (CDP lanes): network ids, asset addresses | _ops_lanes.cjs:19 `EXACT_LANES` |
| Network string -> lane key | _ops_lanes.cjs:42 `selectLane(payment)` |
| 402 challenge assembly (body, `payment-required` header, MPP alt) | task-server.js:612 `sendChallenge` |
| Payment intake, lane select, readiness gate | task-server.js:919 onward |
| Settlement dispatch (Base via CDP then self-settle; others CDP) | _ops_rails.cjs:747 `settleExact` |
| Replay protection: one claim per `(rail, txHash)` | _ops_ledger.cjs:395 `claim`, released at :452 |
| Receipt commit (one signed receipt per claimed proof) | task-server.js:1110 `ledger.commit`; _ops_ledger.cjs:425 |
| Make-good when paid but not delivered | _ops_owed.cjs:34 `record`, :63 `matchAsync` (keys on EIP-3009 from:nonce) |
| Idempotency | facilitator lanes: ledger claim on txHash; Base also has the settle store (_ops_settle_base.cjs) |

## 3. What this branch changes

- New `_ops_incentiv.cjs`: config, readiness probe, accepts builder, local payload cross-check, facilitator verify+settle over HTTP, owed adapter. No new npm dependency (viem, already a dependency of this package, decodes the signed tx).
- `_ops_lanes.cjs:51` selectLane: `eip155:24101` -> `incentiv:usdc` only when `INCENTIV_ENABLED=true`.
- `_ops_rails.cjs`: readiness adds lane `incentiv:usdc` only when enabled; `buildAccepts` appends the `incentiv-eoa-tx` option only; `settleExact` dispatches to Incentiv after checking readiness.
- Review fixes (2026-12-11): `incentiv-userop` is not offered, because GROUND-TRUTH documents the user operation payload fields but not the smart-account `callData` shape, so the rail cannot decode token, recipient and amount itself. No facilitator status or lookup endpoint is documented above (only `/supported`, `/verify`, `/settle`, `/health`), so an unknown settle outcome is resolved by `/settle` (`already_settled`) plus `eth_getTransactionReceipt` on the public RPC.
- Second review fixes (2026-12-11): `INCENTIV_RPC_URL` is required for the lane to be ready (R2-3); `already_settled` never delivers without a confirming receipt. The pending store fails closed when unreadable (R2-2), never answers `charged:false` when its record or `/verify` says money may have moved (R2-1), writes under a lock with temp + rename, and prunes resolved records. Receipts without a `transactionHash` are not evidence. All TESTED WITH MOCKS (loopback facilitator and RPC); nothing run against the live network.
- `task-server.js`: an `isIncentiv` settle branch (fail closed, alerts) and the owed ledger fed through `owedView` for Incentiv only.
- Flag off: no lane key in readiness, no entry in `accepts[]`, `eip155:24101` stays an unknown network. Proven by golden test and a scratch-server test.
