import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  ALLOWLISTED_PAYTOS,
  MERCHANTS,
  buildBazaarExtension,
  buildListingTypedData,
  createCappedBuyerSigner,
  createLockedListingSigner,
  sanitizeBazaarExtension,
  selectUserOpTargets
} from '../bazaar-vault-sweep.mjs';
import { CHAIN_ID, USDC, deadlineMarker, transferData } from '../lib.mjs';

const LIB = process.env.INCENTIV_VAULT_LIB || 'C:/Users/Kevan/GitHub_Audit/UnyKorn-X402-aws/tools/keygen/vault-lib.mjs';
let accounts;
let viem;
try {
  viem = await import('viem');
  accounts = await import('viem/accounts');
} catch {
  const req = createRequire(path.resolve(LIB));
  viem = await import(pathToFileURL(req.resolve('viem')).href);
  accounts = await import(pathToFileURL(req.resolve('viem/accounts')).href);
}

test('createLockedListingSigner signs only Incentiv Bazaar Listing v1 on chain 24101 for own payTo', async () => {
  const acct = accounts.privateKeyToAccount(accounts.generatePrivateKey());
  const signer = createLockedListingSigner(acct);
  const ext = buildBazaarExtension({
    method: 'POST',
    exampleInput: { owner: acct.address },
    inputSchema: { type: 'object', properties: { owner: { type: 'string' } } }
  });
  const built = buildListingTypedData(viem, {
    resource: 'https://incentiv.genesis402.com/incentiv/aa/derive-smart-account',
    method: 'POST',
    description: 'Derive Incentiv smart account',
    serviceName: 'Incentiv x402 Suite',
    tags: ['incentiv', 'aa'],
    requirement: {
      scheme: 'incentiv-eoa-tx',
      network: 'eip155:24101',
      asset: USDC,
      amount: '1000',
      payTo: acct.address,
      maxTimeoutSeconds: 120,
      extra: {}
    },
    bazaar: ext,
    expiresAt: Math.floor(Date.now() / 1000) + 240
  });
  const sig = await signer.signTypedData(built.typedData);
  const ok = await viem.verifyTypedData({ ...built.typedData, address: acct.address, signature: sig });
  assert.equal(ok, true);

  await assert.rejects(signer.signTypedData({
    ...built.typedData,
    domain: { name: 'EvilDomain', version: '1', chainId: CHAIN_ID }
  }), /refused/);

  await assert.rejects(signer.signTypedData({
    ...built.typedData,
    domain: { ...built.typedData.domain, chainId: 1 }
  }), /refused/);

  await assert.rejects(signer.signTypedData({
    ...built.typedData,
    message: { ...built.typedData.message, payTo: MERCHANTS.twin }
  }), /refused/);
});

test('createCappedBuyerSigner enforces allowlisted payTos and cumulative USDC sweep cap', async () => {
  const acct = accounts.privateKeyToAccount(accounts.generatePrivateKey());
  const buyer = createCappedBuyerSigner(acct, { maxTotalAtomic: 3000n, allowlistedPayTos: ALLOWLISTED_PAYTOS });
  const baseTx = (to, amt, nonce = 0) => ({
    type: 'eip1559',
    chainId: CHAIN_ID,
    to: USDC,
    value: 0n,
    nonce,
    gas: 100000n,
    maxFeePerGas: 60_000_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    data: transferData(to, amt),
    accessList: [{ address: deadlineMarker(Math.floor(Date.now() / 1000) + 120), storageKeys: [] }]
  });

  await buyer.signTransaction(baseTx(MERCHANTS.twin, 2000n, 0));
  assert.equal(buyer.getSpentAtomic(), 2000n);

  // Non-allowlisted address refused without incrementing spend
  await assert.rejects(buyer.signTransaction(baseTx('0x1111111111111111111111111111111111111111', 500n, 1)), /non-allowlisted/);
  assert.equal(buyer.getSpentAtomic(), 2000n);

  // Exceeding cumulative cap refused
  await assert.rejects(buyer.signTransaction(baseTx(MERCHANTS.genesis402, 1500n, 1)), /exceeds sweep cap/);
  assert.equal(buyer.getSpentAtomic(), 2000n);

  // Within remaining cap succeeds
  await buyer.signTransaction(baseTx(MERCHANTS.digitalgiant, 1000n, 1));
  assert.equal(buyer.getSpentAtomic(), 3000n);

  // Refused / uncharged calls revert cap cleanly without dropping below 0
  buyer.revertUncharged(1000n);
  assert.equal(buyer.getSpentAtomic(), 2000n);
  buyer.revertUncharged(5000n);
  assert.equal(buyer.getSpentAtomic(), 0n);
});

test('sanitizeBazaarExtension strips regex/extra top-level keys from twin challenges', () => {
  const dirtyTwin = {
    title: 'SHA-256 digest',
    category: 'hashing',
    info: { input: { type: 'http', method: 'POST', bodyType: 'json', body: { text: 'hi' } } },
    schema: {
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            body: {
              type: 'object',
              properties: { hex: { type: 'string', pattern: '^0x[0-9a-fA-F]*$' } }
            }
          }
        }
      }
    }
  };
  const cleaned = sanitizeBazaarExtension(dirtyTwin, { method: 'POST', exampleInput: { text: 'hi' } });
  assert.deepEqual(Object.keys(cleaned).sort(), ['info', 'schema']);
  assert.equal(cleaned.schema.properties.input.properties.body.properties.hex.pattern, undefined);
});

test('selectUserOpTargets alternates hosts, skips existing incentiv-userop listings, and respects force/limit', () => {
  const cat1 = Array.from({ length: 50 }, (_, i) => ({ path: `/p1/${i}`, price_atomic: '1000' }));
  const cat2 = Array.from({ length: 100 }, (_, i) => ({ path: `/p2/${i}`, price_atomic: '1000' }));
  const existingBazaar = [
    { resource: 'https://incentiv.genesis402.com/p1/0', accepts: [{ scheme: 'incentiv-userop' }] },
    { resource: 'https://incentiv.digitalgiant.xyz/p2/50', accepts: [{ scheme: 'incentiv-eoa-tx' }] }
  ];

  const picked = selectUserOpTargets({ existingBazaar, cat1Endpoints: cat1, cat2Endpoints: cat2, limit: 3, force: false });
  assert.deepEqual(
    picked.map((x) => x.url),
    [
      'https://incentiv.digitalgiant.xyz/p2/50',
      'https://incentiv.genesis402.com/p1/1',
      'https://incentiv.digitalgiant.xyz/p2/51'
    ]
  );

  const forced = selectUserOpTargets({ existingBazaar, cat1Endpoints: cat1, cat2Endpoints: cat2, limit: 2, force: true });
  assert.deepEqual(
    forced.map((x) => x.url),
    ['https://incentiv.genesis402.com/p1/0', 'https://incentiv.digitalgiant.xyz/p2/50']
  );
});
