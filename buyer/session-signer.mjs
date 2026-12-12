// Signer module that hands back a signer the calling script already unlocked (one passphrase prompt per run).
// scripts/incentiv-roundtrip.mjs calls setSessionSigner(signer) after vault-signer.mjs has unlocked the vault, then points
// INCENTIV_BUYER_SIGNER_MODULE at this file. It holds no key and reads nothing from env, disk or argv.
let current = null;
export function setSessionSigner(s) { current = s; }
export async function getSigner() {
  if (!current) throw new Error('no session signer set; run through scripts/incentiv-roundtrip.mjs');
  return current;
}
