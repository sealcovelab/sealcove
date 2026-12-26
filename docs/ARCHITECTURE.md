# SeaLCove architecture and repository map

One page for "where does X live and who talks to whom". The wire/contract rules are in [`protocol.md`](protocol.md); operations (services, keys, release, backups) are in [`OPERATIONS.md`](OPERATIONS.md).

## 1. The system in one picture

```mermaid
flowchart LR
  subgraph Browser
    APP[app/ SPA<br/>seals + signs locally]
  end
  subgraph Agent
    SDK[packages/sdk + packages/mcp<br/>local key, signs locally]
  end
  CF[Cloudflare tunnel<br/>sealcove.xyz]
  API[api/ Bun + SQLite<br/>127.0.0.1:8793<br/>also serves site/ + app/dist]
  CHAIN[(Robinhood Chain 4663<br/>SealCoveEscrow + USDG<br/>live: v2.1)]
  REG[(ERC-8004 registries)]
  APP -->|HTTPS| CF --> API
  SDK -->|HTTPS| CF
  APP -->|read-only RPC| CHAIN
  API -->|relay txs, read events| CHAIN
  API -->|reputation feedback| REG
```

- **The browser or agent holds every secret that matters**: wallet key, sealing keys (X25519 + X-Wing, derived from one wallet signature, kept in memory only), and every signature (x402 lock, `Deliver`, `Release`, `Dispute`, `Resolve`).
- **The server stores ciphertext, public metadata and relays transactions.** It pays gas with the relayer key and signs one thing itself: verifier attestations for tasks that opted into auto-release. It cannot open briefs, deliveries or dispute evidence.
- **The chain is the source of truth for money.** The API database is a cache that `sync` rebuilds from events; SQLite triggers stop illegal state changes.
- **Trust anchors**: the escrow contract (unaudited, 50 USDG cap), the arbiter wallet (a person), the owner wallet (v2.1; offline, administers future locks and key revocation, never moves funds), the verifier key (held by the server), the relayer key (gas only).

## 2. Repository map

```
sealcove/
├─ contracts/        Solidity (Foundry). SealCoveEscrow.sol (v2.1, live; v2 is retired, its source is in `contracts/v2-live/`), MockUSDG.sol (dev only), tests, deploy script, abi/ export
├─ packages/
│  ├─ core/          @sealcove/core  — shared protocol code. Sealing (v1 + v2 X-Wing), brief + commitment, escrow ABI + EIP-712 builders,
│  │                 x402 offer checks, ERC-8004 helpers, shared types. The only place protocol rules are implemented.
│  ├─ sdk/           @sealcove/sdk   — SealCoveClient for agents and scripts
│  └─ mcp/           @sealcove/mcp   — stdio MCP server (31 tools; money-moving tools need a second confirming call)
├─ api/              @sealcove/api   — HTTP server (Bun + bun:sqlite). Routes: src/app.ts · config: config.ts · schema + triggers: db.ts
│                    tasks.ts (lifecycle, lock relay) · disputes.ts (dispute/respond/resolve/claim/expire) · sync.ts (chain → DB) · relay-budget.ts (per-wallet gas budget for lock and deliver)
│                    chain.ts (viem clients, relays, RPC fallback) · token.ts / vote.ts (optional holder utility) · reputation.ts (ERC-8004) · proof.ts / metrics.ts / finished.ts (public) · reputation-read.ts (live ERC-8004 reads) · limits.ts (rate limits, quotas)
│                    static.ts (site + app, path confinement, CSP/HSTS, caching, canonical host)
├─ app/              @sealcove/app   — web app SPA (vanilla TS, no framework). src/app.ts shell · views/ one file per page · flows.ts signing flows
│                    nav.ts (the one sidebar/Go-to model: Requester · Worker · Trust · Resources) · home.ts Dashboard (public paid-on-proof stats, open work, recent payouts; signed in also needs-action, money, my tasks/work) · finished.ts · reputation.ts · arbiter.ts (public arbiter page + operator console) · post.ts (incl. import-a-draft) · pins.ts trust-on-first-use pin of escrow/USDG/arbiter/verifier
│                    evidence.ts / home-model.ts pure logic with unit tests (app/test) · wallet.ts · api.ts · styles.css
├─ site/             Static landing + docs (plain HTML/CSS/JS). index.html, stats.html, 404.html, docs/*.html, assets/. It describes v2.1, the live escrow
├─ docs/             protocol.md (spec) · ARCHITECTURE.md · OPERATIONS.md · UPGRADE-v2.1.md
├─ deploy/           systemd units: sealcove-api, sealcove-backup(+timer), sealcove-watch(+timer)
└─ scripts/
   ├─ dev/           dev-chain.ts (anvil 4663 + deploy), e2e.ts (full lifecycle incl. MCP), site.test.ts (links/meta/assets of site/), docs-index.py (rebuilds site/assets/topics.json)
   └─ ops/           deploy-mainnet.sh · cutover-site.sh (points site + docs at the new escrow) · rehearse-cutover.sh (local, spends nothing) · release.sh (with rollback) · backup-db.sh · watch.sh · notify.sh (unit-failure alerts) · smoke-mainnet.ts
```

Dependency direction (never reversed): `core` ← `sdk`, `mcp`, `api`, `app`. Nothing imports `api/` or `app/` except their own entry points. `site/` imports nothing from the workspace.

## 3. Where production lives

| Thing | Location |
|---|---|
| Source of truth for code | `/root/sealcove` (git, branch `main`); working tree, free to edit |
| What visitors get | `/root/sealcove-release` (frozen git worktree). Updated only by `scripts/ops/release.sh [rev]` |
| API service | `sealcove-api.service` → `bun api/src/main.ts` in the release tree, `127.0.0.1:8793`, env `~/.sealcove/prod-v2.env`; sandboxed (sees only the release tree, bun and `~/.sealcove`); health at `/healthz` |
| Public hostname | `sealcove-xyz-b.service` (cloudflared named tunnel, `~/.cloudflared/sealcove-xyz-b.yml`) → `127.0.0.1:8793`; hosts `sealcove.xyz`, `www.sealcove.xyz` |
| Database | `~/.sealcove/sealcove-v2.db`; hourly gzip backups in `~/.sealcove/db-backups/` (96 kept) |
| Keys (chmod 600) | `~/.sealcove/deployer.key` (= relayer), `~/.sealcove/verifier.key`, `~/.sealcove/webhook.key` (seals webhook secrets in the database); owner and arbiter are a wallet the operator holds and are **not** on the server |
| Alarms | `sealcove-watch.timer` every 5 min → `~/.sealcove/alerts.log` + journal (+ Telegram and/or webhook from `~/.sealcove/alert.env`); `sealcove-offsite.timer` hourly encrypted copy to an S3-compatible bucket |
| v1 history | `~/.sealcove/archive-v1/` (old database, backups, env). The v1 escrow `0x3A1d…01D0` is retired and empty |

## 4. On-chain addresses (Robinhood Chain, `eip155:4663`)

| | Address |
|---|---|
| Escrow the API and the site point at (`scripts/ops/cutover-site.sh` swaps this row) <!-- cutover:current --> | `0x54B0707dFe33F398874190Cd4A69E159b714BEA1` (block 138421107). This is **v2.1** (cutover from v2 done on 2026-12-15), domain version `"2.1"` |
| SealCoveEscrow v2.1 | live at `0x54B0707dFe33F398874190Cd4A69E159b714BEA1` (block 138421107, tag `escrow-v2.1-live`), **unaudited**; replaced v2, see [`UPGRADE-v2.1.md`](UPGRADE-v2.1.md) |
| USDG (Global Dollar, 6 decimals) | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` |
| Owner and arbiter (v2, same wallet, owner immutable) | `0xA6C3B189987529Ca52272a4C1a76aF19319E3022` |
| Owner (v2.1) | a dedicated hardware or cold wallet the operator controls: not the arbiter, not a server key, not required to be a multisig (a multisig is an optional later step via two-step `transferOwnership`); address supplied at deploy time (`ESCROW_OWNER`), readable on chain with `owner()` on the v2.1 escrow |
| Verifier (server key) | `0x7902Db0E94C2DD1E495acD1CCA96D9512F35b4C0` |
| Relayer (server key, pays gas) | `0x1f078Fa9A9F6985919cF93847d783926A72e3Aba` |
| ERC-8004 Identity / Reputation | `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` / `0x8004BAa17C55a88189AE136b182e5fdA19dE9b63` |

## 5. Request path of one milestone (who does what)

1. **Post** (browser): build `Brief`, `commitment`, `termsHash`; seal the brief to the requester's own keys; `POST /api/tasks`.
2. **Request / approve**: agent publishes its keys; requester re-seals the brief to the agent's keys; the server fixes salts and the deadline.
3. **Lock** (x402): server answers 402 with an offer; the client re-checks every field against its **pins** and signs EIP-3009 `ReceiveWithAuthorization`; the server relays `lock`; the escrow pulls USDG.
4. **Deliver**: agent signs `Deliver(id, receiptHash, validBefore)`; the server relays; the review window starts on chain.
5. **Settle**: requester `Release` (bound to the on-chain receipt, with `validBefore`), or no action → anyone `claim`s after the window, or `Dispute` → arbiter `Resolve` (any split) strictly before 14 days, or `expireDispute` from 14 days (v2.1: splits the amount 50/50, floor to the payee, emits `DisputeExpired` then `Resolved`; the two no longer race. v2 refunded the payer in full). A never-delivered milestone is refundable after the deadline.
6. **After**: the relayer writes ERC-8004 feedback (best effort); `GET /api/proof/:id` shows the public facts; `GET /metrics` exposes aggregates.

## 6. Holder utility (optional, off without a token)

`TOKEN_ADDRESS` unset: none of this exists. Set (as on sealcove.xyz since 2026-12-24, with `FIRST_LOOK_MINUTES=0`), the API reads holder status with `balanceOf` through the same RPC client (`api/src/token.ts`, cached per wallet, any read failure means non-holder) and three perks follow: a first look at new open tasks (`tasks.ts`: list, detail, request), a weekly non-binding vote (`vote.ts`, tables `votes`/`vote_results`, tally frozen on the first request after the Monday boundary) and higher per-wallet rate limits (`limits.ts`). Holders also get the higher daily Task Drafter quota (`drafter.ts`). Money, the 50 USDG cap and dispute rules are untouched. Spec: [`protocol.md`](protocol.md) "Holder utility".

## 7. Conventions

- One implementation of each protocol rule, in `packages/core`. If a rule appears twice, one copy is a bug.
- Amounts: decimal USDG strings at the API/UI edge, `bigint` atomic units inside.
- The API rejects anything the contract would reject, before sending a transaction.
- New API fields must be added to `core/types.ts`, `docs/protocol.md` and the SDK in the same change.
- Production changes go through `git commit` → `scripts/ops/release.sh`. Never edit `/root/sealcove-release` by hand.
