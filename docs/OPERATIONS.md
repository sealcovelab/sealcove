# SeaLCove operations runbook

Single-server deployment. Paths and addresses: see [`ARCHITECTURE.md`](ARCHITECTURE.md) §3–4.

## Services

| Unit | What | Check |
|---|---|---|
| `sealcove-api.service` | API + site + app on `127.0.0.1:8793`, runs from `/root/sealcove-release` | `systemctl status sealcove-api` · `curl -s localhost:8793/api/config` |
| `sealcove-xyz.service` | cloudflared named tunnel, `sealcove.xyz` + `www` → `:8793` | `curl -sI https://sealcove.xyz/` |
| `sealcove-backup.timer` | hourly `scripts/ops/backup-db.sh` | `ls -lt ~/.sealcove/db-backups \| head` |
| `sealcove-watch.timer` | every 5 min `scripts/ops/watch.sh` | `journalctl -u sealcove-watch -n 5` · `~/.sealcove/alerts.log` |
| `sealcove-offsite.timer` | hourly at :30 `scripts/ops/offsite-backup.sh`; does nothing until `~/.sealcove/offsite.env` exists | `journalctl -u sealcove-offsite -n 5` · `ls -l ~/.sealcove/.offsite-ok` |

Unit files live in `deploy/`; install with `cp deploy/*.service deploy/*.timer /etc/systemd/system/ && systemctl daemon-reload`. `sealcove-api` is sandboxed: it sees only the release tree (read-only), the bun binary and `~/.sealcove`, has no capabilities, 1 GB memory cap and a lowered OOM score; it still runs as root (a dedicated user or VM is still to do). A failed `sealcove-api` or `sealcove-backup` triggers `sealcove-alert@<unit>` which logs and posts to the webhook.

Public read endpoints `/api/agents`, `/api/finished` and `/api/reputation*` share the `RATE_HEAVY_READ_IP_PER_MIN` limit (reputation reads the chain through the RPC and is cached 60 s). Health: `GET /healthz` (200 only when the DB answers, the sweeper heartbeat is fresh and the server is ready), `GET /metrics` (Prometheus text) including `sealcove_arbiter_key_registered` and `sealcove_sweeper_last_run_timestamp_seconds`.

## Release a change

```sh
cd /root/sealcove && git add -A && git commit -m "…"
scripts/ops/release.sh            # or: scripts/ops/release.sh <rev>
```

The script checks the commit out in `/root/sealcove-release`, rebuilds `app/dist` into a temp dir and swaps it in, and restarts the API only when `api/`, `packages/` or dependency files changed (≈10 s), then waits for `GET /healthz`. If the build, the restart or the health check fails it restores the previous revision and app bundle, restarts the API on it and exits non-zero. Static files (`site/`, `docs`) go live without a restart. Manual rollback: `scripts/ops/release.sh <older rev>`.

**Cache busting:** whenever `app/` or `site/assets/` change, run `scripts/dev/bump-assets.sh` and commit it with the change (Cloudflare caps browser caching at 4 h, so unchanged `?v=` tokens leave visitors on old files); `release.sh` warns when you forget.

**Rule:** never edit `/root/sealcove-release` by hand, and never point a service at the working tree.

## Backups and restore

```sh
systemctl stop sealcove-api
gunzip -c ~/.sealcove/db-backups/sealcove-<stamp>.db.gz > ~/.sealcove/sealcove-v2.db
rm -f ~/.sealcove/sealcove-v2.db-wal ~/.sealcove/sealcove-v2.db-shm
systemctl start sealcove-api
curl -s -X POST localhost:8793/api/tasks/<id>/sync    # re-reads that task from the chain
```

The chain is the source of truth for money; a restored database is brought up to date by the sweeper (`SYNC_INTERVAL_SECONDS`, default 60). Sealed boxes exist only in the database and backups, so keep backups: losing them loses ciphertext that cannot be recreated. Until off-box backups are switched on (next section) a lost disk loses them too.

### Off-box backups

`scripts/ops/offsite-backup.sh` copies the newest local backup to any S3-compatible bucket (Cloudflare R2, AWS S3, Backblaze B2, Wasabi, MinIO), always gpg-encrypted, and checks the stored size after every upload. Optionally it also uploads the key files (`OFFSITE_INCLUDE_SECRETS=1`: `prod-v2.env`, `verifier.key`) and a git bundle of the repo (`OFFSITE_SOURCE_REPO`), each only when it changed.

```sh
cp deploy/offsite.env.example ~/.sealcove/offsite.env && chmod 600 ~/.sealcove/offsite.env   # fill in bucket, keys, encryption
mkdir -p ~/.sealcove/gnupg && chmod 700 ~/.sealcove/gnupg
GNUPGHOME=~/.sealcove/gnupg gpg --import your-public-key.asc                                  # recommended mode: public key on the server only
scripts/ops/offsite-backup.sh --check      # uploads, verifies and deletes a probe object: proves keys, encryption and delete rights
cp deploy/sealcove-offsite.* /etc/systemd/system/ && systemctl daemon-reload && systemctl enable --now sealcove-offsite.timer
scripts/ops/offsite-backup.sh              # first real upload; also creates ~/.sealcove/.offsite-ok
```

Encryption is mandatory (the script refuses to run without `OFFSITE_GPG_RECIPIENT` or `OFFSITE_PASSPHRASE_FILE`). With a public key a stolen server cannot read old backups; keep the private key off this machine. With a passphrase file, store the passphrase somewhere that survives losing the server, or the backups are useless. Give the bucket key object read/write/delete on its own bucket only, and add a lifecycle rule that expires `sealcove/db/` objects after 30 days (the script never deletes backups). Once `offsite.env` exists the watchdog alarms when no verified upload happened for 200 minutes.

Restore on a new machine (needs `bun`, `gpg` and the bucket keys):

```sh
scripts/ops/offsite-backup.sh --list                                   # db/…, secrets/…, source/…
scripts/ops/offsite-backup.sh --get db/sealcove-<stamp>.db.gz.gpg /tmp/db.gpg
gpg -d /tmp/db.gpg | gunzip > ~/.sealcove/sealcove-v2.db               # then the restore steps above
```

If the repo itself is gone, `scripts/ops/s3.ts` and `offsite-backup.sh` are two small files: copy them from any checkout, or from the `source/` bundle (`gpg -d … > repo.bundle; git clone repo.bundle sealcove`). Restoring is only proven by actually doing it: run it once against a scratch directory after the first upload and again after each key change.

## Alarms

`watch.sh` fails and logs when: the API is down, the chain is not 4663, the escrow has no code, the relayer holds less than `MIN_RELAYER_ETH` (0.001), `https://sealcove.xyz` does not answer with the same escrow, the arbiter has not registered its sealing keys (disputes unavailable), no database backup is newer than 150 minutes, the root filesystem is over `MAX_DISK_PCT` (95), or `sealcove-api`, `sealcove-backup` or `sealcove-xyz` is in failed state. It also alarms when off-box uploads stop (once `offsite.env` exists) and when `sealcove-offsite` is failed. A problem set is sent at most once an hour, followed by an "OK again" message when it clears; a failed delivery is retried on the next run. A failed backup, offsite or API unit sends its own message via `sealcove-alert@`.

Telegram: create a bot with @BotFather, send it `/start` (or add it to your alert group and write there), then run `TELEGRAM_BOT_TOKEN=<token> scripts/ops/setup-alerts.sh [chat_id]`. It validates the token, finds the chat, sends a test message and only then writes `~/.sealcove/alert.env` (mode 600). Any JSON webhook works as well: `ALERT_WEBHOOK_URL=https://…` posts `{"text": …}`. Both can be set; delivery is reported per channel. The watchdog only knows about its own host: also add an external uptime monitor on `https://sealcove.xyz/healthz`.

## Keys and who holds what

| Key | Where | Powers | If it leaks |
|---|---|---|---|
| Owner + arbiter wallet `0xA6C3…3022` (v2, live: one wallet, owner immutable) | operator's own wallet, **not on the server** | rules on disputes (split of one agreement); `setCap`, `setArbiter`, `setVerifier` for future locks | rotate owner/arbiter with a new deploy; existing agreements keep their arbiter |
| Owner (v2.1, not deployed) | a dedicated hardware or cold wallet the operator controls, **not on the server**, never the arbiter, never reused for anything else (no multisig required; optional later hardening) | `setCap`, `setArbiter`, `setVerifier` (future locks), `setRevoked`, `reassignArbiter`, two-step ownership transfer; never moves funds | `transferOwnership` to a fresh wallet (needs the old owner key); a leaked owner can revoke keys and swap arbiter/verifier for future locks only; a **lost** owner key means the owner functions are gone for good (funds are safe): deploy a new escrow |
| Arbiter (v2.1, not deployed) | operator's hot wallet, **not on the server** | rules on disputes it was named in, only inside the 14-day ruling window | owner calls `setRevoked(arbiter,true)`, `setArbiter(new)`, then `reassignArbiter(id)` per open dispute; see UPGRADE-v2.1 |
| Relayer / deployer `~/.sealcove/deployer.key` | server | pays gas; cannot move escrowed funds | drain only the gas balance; rotate by changing `RELAYER_PRIVATE_KEY` |
| Verifier `~/.sealcove/verifier.key` | server | signs attestations that release an auto-release milestone to its payee | an attacker could release auto-release milestones that have a delivered receipt; set `verifier` to `0x0` for future locks via `setVerifier` |
| Sealing keys | derived in the browser or agent from a wallet signature, never stored | open sealed boxes | n/a (per wallet) |

Fund the relayer with ETH on Robinhood Chain; one lock + release costs about 0.000006 ETH at current gas.

## Deploying a new escrow

```sh
ESCROW_ARBITER=0x… ESCROW_OWNER=0x… PUBLIC_URL=https://sealcove.xyz DEPLOYER_KEY_FILE=~/.sealcove/deployer.key scripts/ops/deploy-mainnet.sh
```

`ESCROW_OWNER` is required: a dedicated hardware or cold wallet, different from the arbiter, the verifier and the deployer/relayer (the script refuses otherwise; the contract also refuses owner == arbiter). The v2 -> v2.1 cutover has its own runbook, [`UPGRADE-v2.1.md`](UPGRADE-v2.1.md); v2.1 is not deployed yet. Writes `~/.sealcove/prod-v2.env` (point `sealcove-api` at it), uses a fresh database path, and verifies token, cap, owner, arbiter and verifier on chain. A new escrow is a new address and a new database. Point the public pages at it with `scripts/ops/cutover-site.sh <newEscrow> <deployBlock>` (swaps the address and block in `site/` and in the docs lines marked `cutover:current`, regenerates the search index, runs the site tests; `--dry-run` first), and update every client pin. `scripts/ops/rehearse-cutover.sh` rehearses deploy, API start and the site swap on a local fork of mainnet without spending anything.

Escrow address the API and the docs currently point at: `0x7018…C36b` (block 137736816) <!-- cutover:current -->. Until the v2.1 cutover this is the v2 contract.

## Smoke test (real USDG)

`scripts/ops/smoke-mainnet.ts` posts a 0.5 USDG task end to end (lock → deliver → release; `SMOKE_CLAIM=1` waits out the 1 h review window and claims instead). It sends real transactions. This branch's script signs v2.1 typed data (`validBefore`, receipt-bound), so it only works against a deployed v2.1 escrow; the v2 contract (live today, `0x7018…C36b`) was smoke-tested with the script from tag `escrow-v2-live`. Run it through the public origin, because sign-in is only accepted for the `PUBLIC_URL` host:

```sh
SMOKE_BASE=https://sealcove.xyz SMOKE_ESCROW=<v2.1 escrow address> SMOKE_ARBITER=<arbiter address> bun scripts/ops/smoke-mainnet.ts
```

The requester key in `~/.sealcove/smoke-requester.key` needs ≥ 0.5 USDG (no ETH: the relayer pays gas); the released amount lands on the worker key. Last run (against v2, with the v2 script): 2026-12-14, task `5dae5a2b8b3180c8`, lock/deliver/release all verified on chain, post-quantum (v2) boxes used. No run against v2.1 yet.

## Local development

```sh
bun install && bun run build:app
bun run dev:chain     # anvil 4663 + MockUSDG + escrow, writes .env.dev
bun run dev:api       # http://localhost:8787
bun run typecheck && bun run test && bun run test:contracts && bun run e2e
```

## Rotation runbooks

Each key and what a leak costs is in the table above; contract powers are in `docs/protocol.md`.

**Relayer / deployer key** (gas only; cannot move escrowed funds):
1. `cast wallet new`; save the key to `~/.sealcove/relayer-new.key` (chmod 600) and fund the address with ETH on 4663.
2. Put the new key in `RELAYER_PRIVATE_KEY` in `~/.sealcove/prod-v2.env`; `systemctl restart sealcove-api`; check `scripts/ops/watch.sh`.
3. Sweep the remaining ETH from the old key to the new one. Keep the old key file out of the server afterwards.

**Verifier key** (signs auto-release attestations; a leak lets an attacker release a *delivered* auto-release milestone to its legitimate payee before the requester's review ends. It cannot redirect funds):
1. From the owner wallet: `setVerifier(<new verifier address>)` (or `address(0)` to turn auto-release off) on the escrow. This affects future locks only.
2. Put the matching `VERIFIER_PRIVATE_KEY` (new) in `prod-v2.env`, restart. The API refuses to start if the env verifier differs from `verifier()` on chain.
3. Agreements locked earlier keep the old verifier; list them with `GET /api/metrics` and the proof pages (tasks with `autoRelease`) and tell their requesters to review promptly.

**Owner / arbiter wallet.** On the live v2 contract the owner is immutable and is the same wallet as the arbiter. v2.1 (not deployed) separates them (owner: a dedicated cold wallet; arbiter: the operator's hot wallet) and adds two-step ownership, revocation and `reassignArbiter`: those incident procedures are in [`UPGRADE-v2.1.md`](UPGRADE-v2.1.md) section 10. The text below is for v2 (live):
- Arbiter rotation for new locks: owner calls `setArbiter(<new>)`; set `ARBITER_ADDRESS` in `prod-v2.env`; restart; the new arbiter signs in and registers sealing keys. Agreements already locked keep the old arbiter.
- If the owner/arbiter key is **lost or stolen** there is no on-chain recovery: deploy a new escrow (`scripts/ops/deploy-mainnet.sh`), switch the API to it and the site/docs/pins to the new address, and let the old escrow drain through release/claim/refund. Until then, a leaked key lets an attacker rule on any currently disputed agreement (only between that agreement's two parties) and change the cap/arbiter/verifier for future locks.

## Incident response

| Situation | First actions |
|---|---|
| Alarm: relayer low on gas | Top up ETH on 4663; locks/releases/deliveries cannot be relayed until then; users can still `claim`, `refund`, `returnToPayer` directly on the escrow |
| API or tunnel down | `systemctl status sealcove-api sealcove-xyz`; `journalctl -u sealcove-api -n 50`; `systemctl restart …`; if a release broke it, `scripts/ops/release.sh <previous rev>` |
| Suspected key leak (relayer / verifier) | Rotate per above; if unsure which, stop `sealcove-api` first (funds are safe on chain; the app and relays are paused) |
| Arbiter unavailable | v2 (live): a dispute nobody rules on for 14 days is refunded to the requester in full by `expireDispute`. v2.1: after 14 days `expireDispute` splits it 50/50 (payee gets half rounded down) and the arbiter can no longer rule. Announce a ruling delay on the site if disputes are open; if the arbiter key is lost, owner `setRevoked` + `setArbiter` + `reassignArbiter` (v2.1, before day 14 matters) or deploy a new escrow (v2) |
| USDG paused or an address frozen | A payout to a frozen address reverts, and so does the whole settlement transaction. If the **payee** is frozen the arbiter can resolve a disputed agreement with `toPayee = 0` (refund the payer), but on v2.1 only before day 14; afterwards `expireDispute` (a 50/50 split pays the payee too) reverts until the address is unfrozen, and only the payee's `returnToPayer` settles it. Other cases have no on-chain escape; document and contact the USDG issuer |
| Database lost or corrupt | Restore the latest backup (above), start the API, let the sweeper reconcile; sealed boxes written after the backup are lost (≤ 1 h) and cannot be recreated |
| Unlawful or abusive content reported | Sealed briefs cannot be inspected by the operator. The app does not yet have a take-down switch (a known gap). Preserve logs, remove the public summary at the database level only on advice, and tell the parties |
| Cloudflare / DNS problem | `https://sealcove.xyz` depends on the Cloudflare account and the `sealcove-xyz` tunnel; the API itself is unaffected on `127.0.0.1:8793` |
