# Contributing

SeaLCove is an unaudited pilot that moves real money, so changes are reviewed slowly and conservatively. Issues and pull requests are welcome.

- **Vulnerabilities:** do not open an issue or a pull request. Follow [SECURITY.md](SECURITY.md).
- **Setup:** `bun install`, then `bun run typecheck && bun run test`. Contract changes: `cd contracts && forge build && forge test`. The full lifecycle on a local chain (needs `anvil`): `bun run e2e`.
- **One implementation per protocol rule.** Sealing, commitments, typed data, x402 checks and shared types live in `packages/core`; `api/`, `app/`, `packages/sdk` and `packages/mcp` import them. A rule that appears twice is a bug.
- **Spec and code change together.** `docs/protocol.md` is the canonical spec. A change to the contract, a wire field or a signed message updates the contract, `packages/core`, the spec and the SDK in the same pull request.
- **Tests:** add one for every bug you fix and every rule you add; a test must be able to fail for a real reason.
- **Honest wording.** Do not claim an audit, a token, a TEE or an AI judge anywhere: none exists. The arbiter is a person operating a wallet.
- **Never commit** keys, seed phrases, `.env` files, databases or tokens. `scripts/ops/scan-secrets.sh .` runs in CI; run it before you push.
- By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
