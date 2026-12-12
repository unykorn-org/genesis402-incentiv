# Incentiv buy side and agents (read 2026-12-11)

Status: facts below are READ from the cited pages on 2026-12-11. Nothing here was run with real money. UNVERIFIED = not confirmed by a source or a live read.
Companion: `GROUND-TRUTH.md`, `RUNBOOK.md`. Buyer client: `packages/incentiv-buyer/` (TESTED WITH MOCKS only).

## 1. What a buyer needs

| Item | `incentiv-eoa-tx` | `incentiv-userop` | Source |
|---|---|---|---|
| Wallet type | plain EOA (same address on every chain) | smart account derived from the owner key, exists only on Incentiv | https://x402.incentiv.io/docs/buyers |
| Holds | USDC for the price, CENT for gas | USDC for price AND gas by default (`gas:"token"`); CENT only if `gas:"native"` | same |
| Who pays gas | the buyer, on top of the price, in CENT | the buyer, in USDC via the Unified Token Paymaster (or CENT) | same |
| Buyer needs CENT | yes | no (default) | same |
| Minimums | no minimum price stated; paymaster minimum 0.026 USDC (userop only); default caps `maxGasFee` 0.25 USDC, `maxNativeGasCost` 100 CENT | | same; README of https://github.com/IncentivNetwork/incentiv-x402-public |
| Typical cost | about 2 CENT per payment; about 0.03 USDC through the paymaster (docs note of 2026-11-19) | | same |
| Allow-list / TransferGate | The facilitator calls `TransferGate.checkApproval` from the sender at /verify and /settle; reasons `transfer_gate_pending` (would escrow), `_blocked`, `_unavailable`. The spec says nothing about receiver-side approval. Whether our sender or payTo needs approval is UNVERIFIED until the first paid test. | on-chain enforcement inside the account as well (SPEC section 8) | https://raw.githubusercontent.com/IncentivNetwork/incentiv-x402-public/main/docs/SPEC.md |
| Gate contract | TransferGate `0x66F51d740d0Ab781bc525B52d0d35D0585086Aa1` | | https://incentiv.io/docs/developers/contracts.html |
| Their own e2e budget | 0.10 USDC + 12 CENT at the test EOA, or 0.40 USDC at a test smart account | | repo README |

Measured 2026-12-11 on `https://rpc.incentiv.io`: `eth_gasPrice` = 0x1d721ffab000 (32,376 gwei), `eth_maxPriorityFeePerGas` = 1 gwei. A USDC `transfer` of about 65,000 gas (ASSUMED typical, not measured) costs about 2.10 CENT, matching the docs. Worst case at the 120,000 gas cap and 2x price headroom: about 7.8 CENT.

## 2. USDC onto Incentiv from Base, and back

Source: https://incentiv.io/docs/Ecosystem/bridges (page dated 2026-09-17).
1. Open bridge.incentiv.io. 2. USDC, source Base. 3. Connect the wallet holding the USDC on Base. 4. Destination Incentiv (either side must be Incentiv). 5. Enter amount; "Receive to Another Address" sends to a different wallet (a smart account on Incentiv can only be funded this way, per the repo README). 6. Review route, recipient, estimated time, fees; Bridge; approve in wallet. 7. Track at explorer.bridge.incentiv.io.
Back to Base: no separate steps published; the same tool with Incentiv as source and Base as destination (INFERRED, UNVERIFIED).
Fees, minimums, time: NOT PUBLISHED on that page ("estimate shown before you confirm"). UNVERIFIED. Source-chain gas (ETH on Base) is paid on the first leg. The bridge uses Hyperlane per the contracts page; the bridged USDC contract is the one in GROUND-TRUTH.

## 3. How CENT is obtained

- Docs do not publish a faucet, exchange listing or buy path: not found on https://x402.incentiv.io/docs/, the bridge page, or https://incentiv.io/docs (read 2026-12-11).
- Documented route: swap into CENT in the Incentiv wallet (https://incentiv.io/docs/General/SwapTokens.html); the page does not state that CENT is offered as a target, fees or minimums. There is a native DEX with a USDC/WCENT 0.3% pool `0xf9884c2A1749b0a02ce780aDE437cBaDFA3a961D`, Router `0x4a66A8bA9704DD06fE52A027f2B16a3F5D11B048`, WCENT `0xB0f0A14A50F14dc9e6476d61C00cF0375Dd4EB04` (contracts page). Using it needs a signed swap and gas: a bootstrap problem for a fresh EOA (a paymaster/smart-account swap, or a small CENT transfer from another holder, is the likely way; UNVERIFIED).
- Price of CENT: not read live. CoinMarketCap listed market cap about 17.7M USD, supply stated 100 billion (WebSearch 2026-12-11), which implies about 0.000177 USD per CENT. UNVERIFIED (circulating supply unknown).

## 4. ERC-8004, agent directory, x402 discovery

- ERC-8004 identity or reputation registry on Incentiv: NONE FOUND. Not on the contracts page (core, DEX, staking, bridge tokens, oracle only), not in the 8 public repos of github.com/IncentivNetwork (incentiv-x402-public, incentiv-mcp, incentum-pow, ui-sdk, dapp-sdk, safe-deployments, safe-wallet-monorepo, chains), not in the x402 docs or SPEC, and a web search found no link. Treat as absent. Our 39 agents live on Base.
- x402 discovery on Incentiv: REAL and live. `GET https://x402.incentiv.io/supported` returns `extensions: ["bazaar","incentiv-listing"]`. `GET https://x402.incentiv.io/discovery/resources` returned 19 listings on 2026-12-11 (`limit 20, offset 0, total 19`), also `/discovery/search` (README). Source: https://github.com/IncentivNetwork/incentiv-x402-public README (discovery section).
- How a seller is listed (README): the seller uses `declareDiscoveryExtension` and `bazaarResourceServerExtension`, signs the listing with the payTo key through `createMerchantListingExtension`, declares `"incentiv-listing": {}` on the route, and proves host ownership at `https://<host>/.well-known/x402-incentiv` (fallback `/.well-known/x402`). Limits: 50 listings per payTo, 50 per domain, 2,000 total. Discovery is "optional and off by default" on a facilitator; this one has it on.
- Consequence: those listing helpers live in `@incentiv/x402` and the rail does not use that package on the sell path. Getting listed means (a) signing a listing with the payTo key (vault-signed, never a browser) and (b) serving the `.well-known` file from our site. Neither is built. Listing text is public copy: needs the rules/11 fact check first.
- Agents tie-in (design only, NOT BUILT): our 8004 agents can carry the Incentiv payTo and `eip155:24101` in their service metadata so a buying agent that finds an agent on Base can pay on Incentiv; discovery of the service itself happens through the Incentiv bazaar, not through 8004.

## 5. `@incentiv/x402` client API

Source: https://registry.npmjs.org/@incentiv/x402 ; https://x402.incentiv.io/docs/buyers ; README (all read 2026-12-11).
- Version 0.2.1 (published 2026-12-11T12:45Z, same day: very new), MIT, ESM, Node >= 22.18.0. Publisher/maintainers `birua` and `incentiv-drn`. Repo https://github.com/IncentivNetwork/incentiv-x402-public. No `preinstall`/`install`/`postinstall` scripts.
- Dependencies (7): viem 2.58.10, tldts 7.6.4, express ^5.1.0, @x402/core 2.32.0, @x402/fetch 2.32.0, @x402/express 2.32.0, @x402/extensions 2.32.0. Transitive count not measured.
- Exports: `IncentivEoaTxClientScheme`, `IncentivUserOpClientScheme`, `DEFAULT_MAX_NATIVE_GAS_COST`; subpaths `./client ./server ./eoa/client ./eoa/server ./facilitator ./eoa/facilitator`.
- Minimal pay example (from the docs):
```ts
const client = new x402Client();                       // @x402/core/client
client.register("eip155:24101", new IncentivEoaTxClientScheme({ owner: privateKeyToAccount(process.env.PAYER_KEY) }));
const fetchWithPayment = wrapFetchWithPayment(fetch, client);   // @x402/fetch
const res = await fetchWithPayment("https://api.example.com/weather");
```
Their example reads a private key from env. Our buyer does not do that (signer injected from the vault, see section 7).
- Wire format (SPEC): 402 carries `PAYMENT-REQUIRED`; retry carries `PAYMENT-SIGNATURE`; settlement answer `PAYMENT-RESPONSE`. The exact envelope of PAYMENT-SIGNATURE is NOT shown in the spec; our buyer sends base64 JSON `{x402Version:2, resource?, accepted, payload:{signedTransaction}}`, which is how this rail's own intake reads `payment.accepted` and `payment.payload` (`_ops_incentiv.cjs` 168-192) and how x402 v2 clients do it. UNVERIFIED against their facilitator until the first paid test.

## 6. Cost of ONE self-test (our buyer pays our own seller once)

Assumptions: price 0.01 USDC (smallest sensible test; set by the task chosen); EOA scheme; CENT price 0.000177 USD (UNVERIFIED, section 3).

| What | Token | Chain | Amount | USD |
|---|---|---|---|---|
| The payment itself (lands at our own payTo, so it is not lost) | USDC | Incentiv | 0.010000 | 0.010 |
| Gas for the payment, expected (2.10 CENT) | CENT | Incentiv | 2.10 | 0.0004 |
| Gas, worst case (7.8 CENT) | CENT | Incentiv | 7.8 | 0.0014 |
| CENT acquisition via swap (buy 20 CENT headroom, covers swap gas and the payment) | USDC | Incentiv | about 0.01 (20 x 0.000177 = 0.00354, rounded up for pool fee 0.3% and slippage) | 0.010 |
| Bridge Base -> Incentiv: USDC to bridge | USDC | Base | 0.50 | 0.50 |
| Bridge source-chain gas | ETH | Base | UNVERIFIED, allow | up to 0.50 |
| Bridge fee | USDC | | UNPUBLISHED, allow | up to 1.00 |
| Same again, bridging the leftover back to Base (optional) | | | | up to 1.50 |

Sum, outbound only: 0.010 + 0.0014 + 0.010 + 0.50 + 0.50 + 1.00 = 2.0214 USD, so under 5 USD even with every unknown at its allowance; 3.52 USD if the return trip is also done. Of that, about 0.50 USD of USDC remains in the wallet and the 0.010 paid arrives at our own payTo. Fund the buyer wallet with: about 0.50 USDC on Incentiv, about 20 CENT on Incentiv, and a little ETH on Base for the bridge. Each money step needs Kevan's yes; the vault signs.

## 7. Buyer client: what exists

`packages/incentiv-buyer/`: zero dependencies, `incentiv-eoa-tx` only. Signer is injected: env `INCENTIV_BUYER_SIGNER_MODULE` names a module exporting `async getSigner()` returning `{ address, signTransaction(tx) -> 0x02... }` (shape of a viem local account; a vault-backed signer module is the owner's to write and is NOT BUILT). No key in env, file or argument; unknown flags rejected.

## 8. Founder flags

- F-IB-1 `@incentiv/x402` NOT installed. Reason: 0.2.1 was published the same day (2026-12-11T12:45Z), 7 direct dependencies, and its README reads a payer private key from env. If installed later: exact pin 0.2.1, `npm install --ignore-scripts` inside `packages/incentiv-buyer/` only, then re-run the tests and diff `node_modules/@incentiv/x402/dist` against the repo tag. Decision needed from Kevan before any install.
- F-IB-2 Listing the seller in the Incentiv bazaar (signing with the payTo key, `.well-known` file on our host, public copy): needs Kevan's yes and the rules/11 check.
- F-IB-3 Whether a vault-backed signer module may be created for the buyer (keys and signing: Kevan's go).
- F-IB-4 Fee shape (`maxFeePerGas` 2x gasPrice, tip from `eth_maxPriorityFeePerGas`) and the PAYMENT-SIGNATURE envelope are our reading; calibrate on the first paid test.
