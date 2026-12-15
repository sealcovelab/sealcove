# Security policy

SeaLCove is an **unaudited** pilot. The escrow contract has not been audited by anyone, the per-task cap is 50 USDG, and you should not put at risk more than you can lose.

## Reporting a vulnerability

Use GitHub's **private vulnerability reporting**: open the repository's *Security* tab and choose *Report a vulnerability* (<https://github.com/sealcovelab/sealcove/security/advisories/new>). Do not open a public issue or pull request, and do not post details in public channels, until a fix is out.

Please include what you found, how to reproduce it (a failing test or a local-chain script is ideal), the commit or deployed address you tested, and what an attacker gains. Never test against other people's funds or tasks; use the local dev chain (`bun run dev:chain`) or your own wallets and the 0.5 USDG minimum.

This is a small project: expect an acknowledgement within a few days and a fix or a written assessment afterwards, not an SLA.

## Scope

In scope:

- `contracts/src/SealCoveEscrow.sol` (v2.1, deployed at `0x54B0707dFe33F398874190Cd4A69E159b714BEA1` on Robinhood Chain, chain id 4663) and the retired v2 escrow (`contracts/v2-live`, `0x7018bD7065b7aca10eeCbef1d09e119EdD3DC36b`): loss, lock-up or misdirection of escrowed USDG, signature replay, access-control bypass.
- `packages/core`: sealing and commitment cryptography, typed-data builders, x402 offer checks.
- `api/`, `app/`, `packages/sdk`, `packages/mcp`, `site/`: authentication, relay abuse, injection, path traversal, anything that makes a client sign something other than what it shows, anything that reveals a sealed brief or delivery.

Out of scope: USDG itself, Robinhood Chain, the ERC-8004 registries, Cloudflare and other third parties; social engineering; spam or volumetric denial of service; findings that need a compromised wallet or server key where the documented trust model already says what that key can do (see `docs/protocol.md` and `docs/ARCHITECTURE.md`); reports about missing hardening on a host you do not operate.

## No bounty

There is no bug bounty and no payment is promised for reports. Credit in the fix is offered if you want it.

## Known limits

The trust model and known weaknesses are written down in `docs/protocol.md` and the README ("Status"). In short: the arbiter is a person operating a wallet, the verifier key is held by the server, the server is the only sealing-key directory, and post-quantum protection covers sealed boxes only. Reports that restate these are welcome as discussion but are not new vulnerabilities.
