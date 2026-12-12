// Test-only signer module. Records what it is asked to sign (and the options buy() hands it); holds no key.
export async function getSigner(opts) {
  globalThis.__signerLoads = (globalThis.__signerLoads || 0) + 1;
  globalThis.__signerOpts = opts;
  return {
    address: '0x1111111111111111111111111111111111111111',
    async signTransaction(tx) {
      (globalThis.__signCalls ||= []).push(tx);
      return '0x02' + 'ab'.repeat(40);
    }
  };
}
