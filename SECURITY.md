# Security policy

## Reporting a vulnerability

Email **security@unykorn.org** with the subject `SECURITY genesis402-incentiv`. Please include the affected file, a description,
and steps to reproduce. Do not open a public issue for a security problem.

We acknowledge reports within 3 business days.

## Scope

- `rail/_ops_incentiv.cjs`: the money path. Any way to get a result delivered without the exact quoted USDC reaching the
  quoted address on Incentiv Mainnet, to be paid twice for one payment, or to be credited with someone else's payment, is in scope.
- `buyer/`: any way to make the buyer sign more than its cap, sign for a different recipient, or pay twice for one call.

## Handling rules in this repository

- No private keys, seed phrases, API keys or passwords in the repository, in tests, or in CI. Tests generate throwaway keys in-process.
- Secret scanning with push protection is on; a push containing a detected secret is blocked.
- `main` is protected: changes land through pull requests that pass CI.
- Dependencies are pinned exactly and watched by Dependabot.

UnyKorn LLC is a technology and administration service provider. It is not a bank, broker-dealer, exchange, custodian,
trustee, transfer agent, money transmitter or issuer.
