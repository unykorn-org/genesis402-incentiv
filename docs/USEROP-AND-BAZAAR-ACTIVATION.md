# Incentiv Smart Account (`incentiv-userop`) & Bazaar Discovery Activation

**Status:** STAGED, NOT LIVE ON `twin.unykorn.org` (requires Kevan's explicit go before running `install.sh --switch` or signing discovery listings).

This runbook covers two staged upgrades for Genesis402 on Incentiv Mainnet (`eip155:24101`):

1. **Enabling `incentiv-userop`** so Incentiv ERC-4337 Smart Accounts can pay for Genesis402 calls and cover gas in USDC through Incentiv's Unified Token Paymaster (`0x43000f785EB43BcB4961C5c70276eD00e088972c`) without holding native `CENT`.
2. **Publishing `/.well-known/x402-incentiv` & Incentiv Bazaar Discovery** so agents querying `https://x402.incentiv.io/discovery/resources` and `/discovery/search` discover Genesis402 routes.

---

## 1. Enabling `incentiv-userop` on the Live Rail (`twin.unykorn.org`)

`_ops_incentiv.cjs` already implements full local verification for `incentiv-userop` (recomputing EntryPoint v0.7 `userOpHash`, checking the deadline-bound nonce lane, canonically decoding `executeBatch` to verify exact `transfer(payTo, amount)` plus optional paymaster transfer, and confirming `UserOperationEvent` + USDC `Transfer` on-chain).

### Staged Constants (verified against `@incentiv/x402` 0.2.1 & `SPEC.md`)
- `INCENTIV_ENABLED=true`
- `INCENTIV_USEROP_ENABLED=true`
- `INCENTIV_PAYMASTER_ADDRESS=0x43000f785EB43BcB4961C5c70276eD00e088972c`
- EntryPoint v0.7: `0x3eC61c5633BBD7Afa9144C6610930489736a72d4`

### Canary & Switch Commands (on `unykorn-rail-01` as `ubuntu`, after Kevan's `APPROVE`)

1. Build & upload the release bundle from the merged branch:
   ```bash
   bash packages/fth-x402-site/deploy/incentiv/build-bundle.sh
   ```
2. Run **canary only** (writes nothing to the live app directory or systemd drop-ins):
   ```bash
   bash deploy/incentiv/install.sh --with-userop
   ```
   `served-checks.mjs --expect on --expect-userop` verifies on private port `3197`:
   - `GET /health` reports `lanes["incentiv:usdc"].payable === true` and `schemes: ["incentiv-eoa-tx", "incentiv-userop"]`
   - Paid routes list both `incentiv-eoa-tx` and `incentiv-userop` (with `extra.entryPoint = 0x3eC61c5633BBD7Afa9144C6610930489736a72d4`)
   - `GET /.well-known/x402-incentiv` returns `200 {"network":"eip155:24101","payTo":["0xFCc1D28Ad797d65CDDb2A7219c5BE6B062653cb3"]}`
3. Switch live (only after canary passes and Kevan approves):
   ```bash
   bash deploy/incentiv/install.sh --with-userop --switch
   ```
4. **One-step rollback:**
   ```bash
   bash deploy/incentiv/rollback.sh
   ```

---

## 2. Verifying `/.well-known/x402-incentiv`

Per `IncentivNetwork/incentiv-x402-public` discovery rules:
- `https://twin.unykorn.org/.well-known/x402-incentiv` MUST return **HTTP `200` `application/json`** directly on port 443 with **zero redirects** and **zero Cloudflare bot-challenge HTML**:
  ```json
  {
    "network": "eip155:24101",
    "payTo": [
      "0xFCc1D28Ad797d65CDDb2A7219c5BE6B062653cb3"
    ]
  }
  ```
- When `INCENTIV_ENABLED` is not `"true"`, `task-server.js` returns HTTP `404` (`{"error":"incentiv_not_enabled"}`).

Verify from any machine after deploy:
```powershell
Invoke-WebRequest -Uri 'https://twin.unykorn.org/.well-known/x402-incentiv' -MaximumRedirection 0 -UseBasicParsing
```

---

## 3. Incentiv Bazaar Discovery Listing (`bazaar` + `incentiv-listing`)

`https://x402.incentiv.io/supported` advertises `extensions: ["bazaar", "incentiv-listing"]` (limit: **50 listings per `payTo`**, **50 per domain**, **2,000 total**).

### Key-Hygiene Requirement (Important)
Upstream `createMerchantListingExtension` signs EIP-712 listing proofs with the `payTo` private key (valid 5 minutes per quote). **Never place a treasury private key on the rail host.** Instead:
- Either dedicate a separate sweep-only receiving address for discoverable Incentiv routes or sign listing metadata through a KMS / Wallet Vault signer endpoint outside the web process.
- Pair each discoverable route with `bazaar` input/output schema metadata and `"incentiv-listing": {}` in the route config.
- After the first paid discovery-tagged call settles through `https://x402.incentiv.io`, verify registration at:
  ```powershell
  Invoke-RestMethod -Uri 'https://x402.incentiv.io/discovery/resources'
  ```
