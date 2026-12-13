# genesis402-incentiv

> Genesis402's Incentiv lane: the rail module that accepts USDC on Incentiv Mainnet, the reference buyer, and their documentation.

## Repository layout

| Path | What it is |
|---|---|
| `rail/_ops_incentiv.cjs` | The Incentiv lane of the Genesis402 rail: offers, local payment checks, facilitator verify/settle, on-chain confirmation. Node built-ins + `viem` only. |
| `rail/_ops_incentiv_userop_test.cjs` | Smart-account (`incentiv-userop`) tests |
| `buyer/` | Reference buyer CLI, zero dependencies, caps and no-double-pay rules |
| `scripts/` | Read-only health check, round-trip self-test (`--to-smart-account` supported), and smart-account USDC→CENT swap (`incentiv-smart-account.mjs`) |
| `docs/` | Ground truth, turn-on, runbook, smart-account & Bazaar activation (`USEROP-AND-BAZAAR-ACTIVATION.md`), buy-side notes, live catalog manifest |

The rail itself runs from the Genesis402 monorepo; `rail/_ops_incentiv.cjs` here is the canonical copy of its Incentiv lane.

```bash
npm ci
npm test
```

---

# Genesis402 on Incentiv

**Pay-per-call services for AI agents, settled in USDC on Incentiv Mainnet (`eip155:24101`).**

| | |
|---|---|
| **Status** | Lane live on the Genesis402 rail since 2026-12-11 19:22 UTC (release `1211a-incentiv`) |
| **Network** | Incentiv Mainnet, chain id `24101`, CAIP-2 `eip155:24101` |
| **Asset** | USDC `0x16e43840d8D79896A389a3De85aB0B0210C05685`, 6 decimals (bridged) |
| **Receiving address** | `0xFCc1D28Ad797d65CDDb2A7219c5BE6B062653cb3` |
| **Facilitator** | `https://x402.incentiv.io` (Incentiv's own; holds no key, charges no fee) |
| **Schemes** | `incentiv-eoa-tx` (signed EIP-1559 USDC transfer): **live**. `incentiv-userop` (Incentiv smart accounts, gas in USDC through the paymaster): **built and tested, not yet switched on** (`INCENTIV_USEROP_ENABLED`) |
| **Rail** | `https://twin.unykorn.org` · storefront `https://genesis402.com` |

Every Incentiv fact on this page comes from [docs/GROUND-TRUTH.md](docs/GROUND-TRUTH.md) (Incentiv's published spec and live facilitator, read 2026-12-11) or from the code in `rail/_ops_incentiv.cjs`.

---

## Table of contents

1. [How it fits together](#1-how-it-fits-together)
2. [Payment flow, step by step](#2-payment-flow-step-by-step)
3. [What the rail checks before it delivers](#3-what-the-rail-checks-before-it-delivers)
4. [When something goes wrong](#4-when-something-goes-wrong)
5. [For an agent: paying from Incentiv](#5-for-an-agent-paying-from-incentiv)
6. [Operating the lane](#6-operating-the-lane)
7. [Roadmap](#7-roadmap)
8. [Document map](#8-document-map)

**Colour key used in every diagram**

| Colour | Meaning |
|---|---|
| 🟦 Blue | Buyer (an agent on Incentiv) |
| 🟧 Orange | Genesis402 rail (UnyKorn) |
| 🟪 Purple | Incentiv facilitator |
| 🟩 Green | Incentiv chain (final, on-chain) |
| 🟥 Red | Refused / not delivered |

---

## 1. How it fits together

```mermaid
flowchart LR
  classDef buyer fill:#dbeafe,stroke:#2563eb,color:#0f172a
  classDef rail fill:#ffedd5,stroke:#ea580c,color:#0f172a
  classDef fac fill:#ede9fe,stroke:#7c3aed,color:#0f172a
  classDef chain fill:#dcfce7,stroke:#16a34a,color:#0f172a

  A["Agent on Incentiv<br/>(EOA wallet, USDC + CENT)"]:::buyer
  R["Genesis402 rail<br/>twin.unykorn.org"]:::rail
  F["Incentiv facilitator<br/>x402.incentiv.io"]:::fac
  C[("Incentiv Mainnet<br/>chain 24101")]:::chain

  A -- "1 · call a paid route" --> R
  R -- "2 · 402 + price in USDC" --> A
  A -- "3 · retry with signed USDC transfer" --> R
  R -- "4 · verify + settle" --> F
  F -- "5 · broadcast" --> C
  R -. "6 · confirm receipt when unsure" .-> C
  R -- "7 · result + signed receipt" --> A
```

The rail never holds the buyer's funds. The buyer signs a plain USDC `transfer` to our receiving address; the facilitator broadcasts it; the rail delivers only once the payment is settled.

---

## 2. Payment flow, step by step

```mermaid
sequenceDiagram
  autonumber
  box rgb(219,234,254) Buyer
    participant A as Agent (EOA)
  end
  box rgb(255,237,213) Genesis402
    participant R as Rail
  end
  box rgb(237,233,254) Incentiv
    participant F as Facilitator
  end
  box rgb(220,252,231) Chain
    participant C as Incentiv 24101
  end

  A->>R: GET/POST paid route (no payment)
  R-->>A: 402 · accepts[] includes scheme incentiv-eoa-tx,<br/>network eip155:24101, asset USDC, payTo, amount (atomic), maxTimeoutSeconds
  Note over A: Build EIP-1559 tx: to = USDC, data = transfer(payTo, amount),<br/>value 0, gas ≤ 120000, access list carries the "x402" deadline marker
  A->>A: Sign (the key never leaves the agent)
  A->>R: Retry with X-PAYMENT {signedTransaction}
  R->>R: Local checks (section 3). Any mismatch = refuse, nothing sent
  R->>F: POST /verify
  F-->>R: isValid
  R->>F: POST /settle (waits up to 60 s)
  F->>C: broadcast transfer
  C-->>F: mined
  F-->>R: success + transaction hash
  R-->>A: 200 · result + signed receipt (tx hash)
```

---

## 3. What the rail checks before it delivers

Price, asset, receiving address, network and scheme are set by the rail, never by the payer. The payer's signed transaction is decoded locally and compared field by field.

| # | Check | Refused with |
|---|---|---|
| 1 | Scheme is `incentiv-eoa-tx` | `invalid_scheme` / `scheme_not_offered` |
| 2 | Network is `eip155:24101` and the tx chain id is `24101` | mismatch, not sent |
| 3 | Transaction is EIP-1559 (type 2), `value` 0 | not sent |
| 4 | `to` is the USDC contract | asset mismatch |
| 5 | Calldata is exactly `transfer(payTo, amount)` with OUR `payTo` | payTo mismatch |
| 6 | `amount` equals the route price in atomic units, exactly | amount mismatch |
| 7 | Gas limit ≤ 120000 | not sent |
| 8 | Deadline marker present and within `maxTimeoutSeconds` (≤ 300) + 5 s | expired |
| 9 | The payment has not been claimed before (replay) | already claimed |
| 10 | Facilitator answers cleanly; anything else fails closed | not delivered |

```mermaid
flowchart TD
  classDef ok fill:#dcfce7,stroke:#16a34a,color:#0f172a
  classDef bad fill:#fee2e2,stroke:#dc2626,color:#0f172a
  classDef step fill:#ffedd5,stroke:#ea580c,color:#0f172a

  P["Payment received"]:::step --> L{"Local checks 1-8 pass?"}:::step
  L -- no --> X1["Refuse · nothing sent to the facilitator"]:::bad
  L -- yes --> Q{"Already claimed?"}:::step
  Q -- yes --> X2["Refuse · replay"]:::bad
  Q -- no --> V{"Facilitator /verify valid?"}:::step
  V -- no --> X3["Refuse · reason passed through"]:::bad
  V -- yes --> S{"/settle success?"}:::step
  S -- yes --> D["Deliver + signed receipt"]:::ok
  S -- "unknown<br/>(already_settled, timeout)" --> K{"On-chain receipt confirms<br/>the USDC transfer?"}:::step
  K -- yes --> D
  K -- no --> O["Not delivered · recorded as owed<br/>for operator review"]:::bad
```

---

## 4. When something goes wrong

| Situation | What the buyer sees | What happens to the money |
|---|---|---|
| Any local check fails | 402 with a reason; nothing broadcast | Nothing moved |
| Facilitator down or slow | Request refused | Nothing moved |
| `/settle` outcome unknown | Answer says "uncertain" with a ticket | Rail checks the chain; delivers only if the transfer is confirmed |
| Paid but the task failed | Error plus ticket | Recorded as owed; operator resolves (deliver or refund) |
| Same payment sent twice | Second attempt refused or returns the first result | Paid once |

The facilitator reports a payment as settled to at most one `/settle` call; a retry after `settle_timeout` resends the same payload (Incentiv SPEC 2.3).

---

## 5. For an agent: paying from Incentiv

**What the agent needs**

| Item | Amount | Why |
|---|---|---|
| USDC on Incentiv | the route price | the payment itself |
| CENT on Incentiv | about 2 CENT per payment (Incentiv docs, 2026-11-19; not measured here) | gas for an EOA transfer |

Funding: USDC bridges from Base, Ethereum, Arbitrum, Optimism or Polygon at `https://bridge.incentiv.io`.

**Minimal loop**

```mermaid
flowchart LR
  classDef buyer fill:#dbeafe,stroke:#2563eb,color:#0f172a
  classDef rail fill:#ffedd5,stroke:#ea580c,color:#0f172a
  a["Call route"]:::buyer --> b["Read 402<br/>pick eip155:24101"]:::rail --> c["Sign USDC transfer<br/>with deadline marker"]:::buyer --> d["Retry with<br/>X-PAYMENT"]:::buyer --> e["Result + receipt"]:::rail
```

Our reference buyer is in [`buyer/`](buyer/README.md): it refuses to pay more than its cap, checks every field of the 402 against its own configuration, never pays twice for one call, and signs through the Wallet Vault.

---

## 6. Operating the lane

| Task | Where |
|---|---|
| Switch on / off (`INCENTIV_ENABLED`), configuration variables | [TURN-ON.md](docs/TURN-ON.md), header of `rail/_ops_incentiv.cjs` |
| Read-only health check | `node scripts/incentiv-check.mjs <payTo>` |
| Incidents, owed payments, rollback | [RUNBOOK.md](docs/RUNBOOK.md) |
| Round-trip self test (Base → bridge → pay) | `scripts/incentiv-roundtrip.mjs`, steps in [TURN-ON.md](docs/TURN-ON.md) |

```mermaid
stateDiagram-v2
  classDef off fill:#fee2e2,stroke:#dc2626
  classDef on fill:#dcfce7,stroke:#16a34a
  [*] --> Off
  Off --> Canary: install without --switch<br/>(private port, served checks)
  Canary --> Off: checks fail · candidate removed
  Canary --> Live: install --switch (backup first)
  Live --> Off: INCENTIV_ENABLED unset, or roll back from ~/rail-backups
  class Off off
  class Live on
```

---

## 7. Roadmap

| Item | State |
|---|---|
| `incentiv-eoa-tx` payments | Live on `twin.unykorn.org` (`375/380` routes advertising `eip155:24101`) |
| `incentiv-userop` (ERC-4337 smart accounts, gas in USDC through Incentiv's paymaster; the only scheme Incentiv's own agent wallet pays with) | **Built and tested (35 rail tests), staged behind `INCENTIV_USEROP_ENABLED=true`.** Follows Incentiv SPEC.md section 4 and `@incentiv/x402` 0.2.1: recomputed EntryPoint v0.7 hash, nonce lane bound to the deadline, canonical `executeBatch` with exactly one transfer of the price to payTo, delivery only after the chain shows the operation succeeded with that transfer inside it. See [USEROP-AND-BAZAAR-ACTIVATION.md](docs/USEROP-AND-BAZAAR-ACTIVATION.md). |
| Buyer & smart-account funding | **Funded on Incentiv (`24101`):** buyer EOA `0x7d9a65d06dcc435a52D5880C6310Bd6E96c156DB` holds USDC + CENT; deployed smart account `0xa25adE464ad001faddfBF38EA3ba668177Beda9b` holds USDC; `INCENTIV_PAYTO` (`0xFCc1D28Ad797d65CDDb2A7219c5BE6B062653cb3`) is live. |
| Joint announcement & Bazaar discovery | Staged: `/.well-known/x402-incentiv` + `bazaar` / `incentiv-listing` ([USEROP-AND-BAZAAR-ACTIVATION.md](docs/USEROP-AND-BAZAAR-ACTIVATION.md)) |

---

## 8. Document map

| Document | What it holds |
|---|---|
| **README.md** (this page) | Overview, flows, checks, failure handling |
| [GROUND-TRUTH.md](docs/GROUND-TRUTH.md) | Every Incentiv fact with its source and read date |
| [TURN-ON.md](docs/TURN-ON.md) | Configuration and switch-on steps |
| [USEROP-AND-BAZAAR-ACTIVATION.md](docs/USEROP-AND-BAZAAR-ACTIVATION.md) | Staged runbook for `incentiv-userop`, `/.well-known/x402-incentiv`, and Bazaar discovery |
| [RUNBOOK.md](docs/RUNBOOK.md) | Incidents, owed payments, rollback |
| [BUY-SIDE-AND-AGENTS.md](docs/BUY-SIDE-AND-AGENTS.md) | Buying from Incentiv, agent notes |
| [`buyer/`](buyer/README.md) | Reference buyer |

---

<sub>UnyKorn LLC is a technology and administration service provider. It is not a bank, broker-dealer, exchange, custodian, trustee, transfer agent, money transmitter or issuer. Not audited.</sub>
