# incentiv-buyer

**Reference buyer for paying Genesis402 routes in USDC on Incentiv Mainnet (`eip155:24101`).**

Part of the [Genesis402 on Incentiv](../README.md) lane.

## Table of contents

1. [What it does](#what-it-does)
2. [Safety rails](#safety-rails)
3. [Flow](#flow)
4. [Usage](#usage)
5. [Signers](#signers)
6. [Tests](#tests)

## What it does

Calls a paid route, reads the 402, picks the Incentiv `incentiv-eoa-tx` offer, signs a plain USDC `transfer` with the x402 deadline marker, re-sends with `X-PAYMENT`, and prints the result. It never pays twice for one call.

## Safety rails

| Rail | Value (source: `lib.mjs`) |
|---|---|
| Hard ceiling per payment | `HARD_CEILING_ATOMIC` = 10000 (0.01 USDC); a caller can lower it, never raise it |
| What is signed on chain 24101 | only a USDC `transfer` at or under the cap, to the payTo the 402 named, checked field by field |
| Gas and fees | bounded by `FEE_CEILINGS` on every chain, whatever the RPC suggests |
| Other chains | refused unless the caller lists them (the round-trip script lists Base for the bridge step) |
| Uncertain settle answer | the pending payment and its ticket are kept (state file, mode 600); a re-run re-sends the **same** payment, never a new one |
| Abandon | `--abandon` clears a pending entry only when the rail no longer reports it as unknown |
| Key handling | the key stays inside the signer; the only thing a person types is the Wallet Vault passphrase at a hidden prompt |

## Flow

```mermaid
flowchart TD
  classDef buyer fill:#dbeafe,stroke:#2563eb,color:#0f172a
  classDef rail fill:#ffedd5,stroke:#ea580c,color:#0f172a
  classDef bad fill:#fee2e2,stroke:#dc2626,color:#0f172a
  classDef ok fill:#dcfce7,stroke:#16a34a,color:#0f172a

  s["buy.mjs &lt;url&gt;"]:::buyer --> p{"Pending payment<br/>for this route?"}:::buyer
  p -- yes --> r["Re-send the SAME payment<br/>(nothing new signed)"]:::buyer
  p -- no --> q["Call route"]:::rail --> c{"402 offers<br/>incentiv-eoa-tx at or under cap?"}:::buyer
  c -- no --> x["REFUSED · nothing signed"]:::bad
  c -- yes --> g["Vault signs USDC transfer"]:::buyer --> w["Write pending entry"]:::buyer --> send["Re-send with X-PAYMENT"]:::rail
  r --> send
  send --> o{"Answer"}:::rail
  o -- "200" --> done["Result printed · pending cleared"]:::ok
  o -- "uncertain" --> keep["Pending kept · re-run later"]:::buyer
```

## Usage

```bash
# dry run: reads the 402 and shows what would be signed; signs nothing
node buy.mjs https://twin.unykorn.org/web/whois --data '{"domain":"example.com"}' --dry-run

# pay once, signing through the Wallet Vault (passphrase typed at a hidden prompt)
INCENTIV_BUYER_SIGNER_MODULE=./vault-signer.mjs \
INCENTIV_BUYER_ADDRESS=<sealed vault address> \
INCENTIV_RPC_URL=https://rpc.incentiv.io \
node buy.mjs <paid route url>

# give up on a pending payment once the rail no longer reports it as unknown
node buy.mjs --abandon <same url>
```

Exit codes: 0 success or dry run · 1 error · 2 refused by a safety rail · 3 the rail did not return 2xx.

## Signers

| Module | Use |
|---|---|
| `vault-signer.mjs` | Opens one sealed Wallet Vault wallet, checks it derives the expected address, signs only what the rails above allow |
| `session-signer.mjs` | Holds a signer another script already unlocked (one passphrase prompt per run); used by `scripts/incentiv-roundtrip.mjs` |

## Tests

```bash
npm test
```

Covers: building and signing the transfer, vault unlock against a throwaway vault, caps, fee ceilings, round-trip arguments, settle tickets, and pending-payment safety (no double payment).

<sub>UnyKorn LLC is a technology and administration service provider. It is not a bank, broker-dealer, exchange, custodian, trustee, transfer agent, money transmitter or issuer. Not audited.</sub>
