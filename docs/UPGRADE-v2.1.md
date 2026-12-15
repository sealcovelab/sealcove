# Upgrade runbook: escrow v2 → v2.1

**Status: v2.1 is live (cutover 2026-12-15).** Mainnet runs escrow **v2.1** at `0x54B0707dFe33F398874190Cd4A69E159b714BEA1` (block 138421107, tag `escrow-v2.1-live`). It replaced escrow **v2** at `0x7018bD7065b7aca10eeCbef1d09e119EdD3DC36b` (block 137736816; tag `escrow-v2-live`). The text below is the runbook as it was written before the cutover. v2.1 is a **new contract with a new address** and a new EIP-712 domain version (`"2.1"`); the API, app, SDK and MCP on the branch cannot talk to the v2 contract and the live v2 stack cannot talk to v2.1. There is no in-place upgrade: this is a clean cutover like v1 → v2 (new escrow, new database file, the old escrow drains on its own). Nothing here has been run on mainnet; the rehearsal in section 4 runs everything except the real transactions.

**v2.1 has not been audited.** What exists: 131+ unit and fuzz tests plus invariants, 14 seeded mutations on the new logic that were all caught (a manual run, not a full mutation campaign), and an end-to-end run of 375 checks on a local chain.

What v2.1 changes: [`protocol.md` §3](protocol.md) ("Changes from v2"). In short: every relayed signature has a `validBefore`; `Release` and `Dispute` are bound to the receipt; the owner is a separate account (never the arbiter) with two-step transfer; the owner can revoke a compromised arbiter or verifier key and reassign its disputes; the arbiter can rule only strictly before day 14 and from day 14 `expireDispute` (anyone) **splits** the disputed amount 50/50 (payee gets `floor(amount × 5000 / 10000)`, the payer the rest, status `Split`, events `DisputeExpired` then `Resolved`) instead of refunding the payer in full (finding C-4); ERC-1271 is gas-capped and EIP-7702 accounts work. Risks v2.1 does **not** fix: C-7 frozen USDG, C-1/C-2/C-5 key directory, C-12 source verification, C-13, and it is not audited.

**Owner policy.** No multisig is required. The owner is one dedicated wallet, a hardware or cold wallet the operator controls: not the arbiter hot wallet, not any server key (relayer, verifier), not the deployer. The contract refuses `owner == arbiter` (`OwnerIsArbiter`); `deploy-mainnet.sh` also refuses an owner equal to the verifier or the deployer/relayer. Moving to a multisig later is optional hardening: `transferOwnership(<multisig>)` from the owner, then the multisig calls `acceptOwnership()` (section 10).

## 1. Order of work at a glance

| # | Section | Needs mainnet? | Downtime |
|---|---|---|---|
| 2 | Pre-flight checklist | read-only | no |
| 4 | Rehearsal on a local fork (`scripts/ops/rehearse-cutover.sh`) | no (spends nothing) | no |
| 5 | Deploy the new escrow (`scripts/ops/deploy-mainnet.sh`) | yes, ETH for gas | no |
| 6 | Prepare the release commit (`scripts/ops/cutover-site.sh`) | no | no |
| 7 | Switch the API and release | restarts the live API | **yes** |
| 8 | Smoke test, then merge `escrow-v2.1` into `main` | real 0.5 USDG | no |
| 9 | Post-cutover tasks | | no |

## 2. Pre-flight checklist (what you must provide)

Do not start section 5 until every line is true.

| Item | You provide / check |
|---|---|
| **Owner wallet** | The address of a dedicated hardware or cold wallet, used for nothing else, different from the arbiter, the verifier key, the relayer/deployer key and the smoke keys. Only its **address** is needed on the day; the key stays offline. Check that you can actually sign with it (sign any message) and that it holds a little ETH on 4663 for later owner transactions (revoke, `setArbiter`, ownership transfer). A wrong or unreachable owner address cannot be fixed: the contract has no way around a lost owner, you would deploy again. |
| **Arbiter** | The operator's hot wallet address (not on the server), different from the owner. You can sign in with it at `https://sealcove.xyz/app/` → `#/arbiter` to register its sealing keys (one free signature; disputes do not work before that). |
| **Funds** | ETH on 4663 on `~/.sealcove/deployer.key` for the deploy (a few cents) plus relaying; ≥ 0.5 USDG on `~/.sealcove/smoke-requester.key` for the smoke test (no ETH needed). `cast balance $(cat ~/.sealcove/deployer.address) --rpc-url https://rpc.mainnet.chain.robinhood.com` |
| **Server keys** | `~/.sealcove/verifier.key` (reused if present; created by the deploy script otherwise), `~/.sealcove/deployer.key` (= relayer), `~/.sealcove/smoke-worker.key`. All chmod 600. |
| **v2 state** | Little or nothing locked: `curl -s https://sealcove.xyz/api/stats` (`money.lockedUsdg`, `tasks.working`) and `curl -s https://sealcove.xyz/api/metrics` (`disputes.open`). Anything locked in v2 stays in v2 (section 11); tell those users before you start. |
| **Code** | On `escrow-v2.1`: `git status` clean, `git merge-base --is-ancestor main escrow-v2.1 && echo ok` prints `ok` (if `main` has new commits, merge `main` into the branch first), and green on that commit: `bun run typecheck && bun run test && bun run test:contracts && bun run e2e`. |
| **Rehearsal** | `scripts/ops/rehearse-cutover.sh` printed `RESULT: PASS` on this commit (section 4). |
| **Host health** | `systemctl is-active sealcove-api sealcove-xyz` both `active`; newest file in `~/.sealcove/db-backups/` is less than 2 hours old; `git -C /root/sealcove-release status --short` empty; `scripts/ops/watch.sh` clean; alert webhook set (`~/.sealcove/alert.env`), so a failed API start pages you. |
| **A time window** | Quiet hours, about 30 minutes, with a second terminal and this document open. |

## 3. Timeline and expected downtime

The times are estimates for a prepared operator; nothing here was timed on mainnet. Only the step marked **downtime** takes the API and the site offline (the Cloudflare tunnel stays up; visitors get errors or cached pages).

| When | Step | Duration | Public effect |
|---|---|---|---|
| days before | Pre-flight, rehearsal, announce the window to anyone with money locked in v2 | | none |
| T+0 | Section 5: deploy, check on chain, verify source | ~5 min | none, v2 keeps running |
| T+5 | Section 6: `cutover-site.sh`, commit on the branch | ~3 min | none |
| T+8 | Section 7: stop API, archive v2 files, install env, `release.sh` | ~3–6 min (**downtime**: release builds the app, restarts the API and waits up to a minute for `/healthz`) | API, app and site down, then new stack up |
| T+15 | Arbiter registers sealing keys (1 min); `/healthz` and `/api/config` checked | ~3 min | disputes unavailable until the keys are registered |
| T+18 | Section 8: smoke test (post → lock → deliver → release) | ~3 min | real 0.5 USDG moves |
| T+22 | Merge to `main`, announce | ~2 min | |
| days after | Section 9 | | |

If the smoke test fails, roll back (section 11) before announcing anything.

## 4. Rehearsal (spends nothing)

```sh
scripts/ops/rehearse-cutover.sh
```

It starts `anvil --fork-url https://rpc.mainnet.chain.robinhood.com --chain-id 4663` on a free port (a local fork of mainnet; if the fork cannot be reached it falls back to a plain anvil with the dev MockUSDG), funds a throwaway deployer with `anvil_setBalance`, runs `scripts/ops/deploy-mainnet.sh` against it with temporary `OUT_ENV`, `DB_PATH`, `VERIFIER_KEY_FILE` and throwaway owner/arbiter addresses, checks the deployed contract through its getters (owner ≠ arbiter, cap 50 USDG, verifier, 14-day timeout, 50% timeout share, `OwnerIsArbiter` enforced), starts the API from the produced env on a free port and asserts `/healthz` ready and the `/api/config` values, and runs `scripts/ops/cutover-site.sh` against a temporary copy of `site/`, `docs/` and `README.md` (dry run, real run, a second run that must refuse). Then it tears everything down and prints `PASS`/`FAIL` per check; the exit status is 1 if anything failed. It refuses to run if `RPC_URL` is set to anything but localhost and never writes to a real chain. `REHEARSE_MODE=mock` forces the fallback; `KEEP=1` keeps the temp directory.

Run it on the commit you will release. It does not prove the smoke test, the real explorer, your owner wallet or the systemd units: those stay with sections 2, 5 and 8.

## 5. Deploy the new escrow

```sh
cd /root/sealcove && git checkout escrow-v2.1 && git status --short   # must be empty
ESCROW_OWNER=0x<owner wallet address> \
ESCROW_ARBITER=0x<arbiter hot wallet address> \
PUBLIC_URL=https://sealcove.xyz \
DEPLOYER_KEY_FILE=~/.sealcove/deployer.key \
OUT_ENV=~/.sealcove/prod-v2.1.env \
DB_PATH=~/.sealcove/sealcove-v2.1.db \
scripts/ops/deploy-mainnet.sh
```

`ESCROW_OWNER` and `ESCROW_ARBITER` have no defaults. The script refuses an owner that equals the arbiter, the verifier or the deployer/relayer, builds the contracts, deploys `SealCoveEscrow` (cap 50 USDG), reads `usdg`, `cap`, `owner`, `arbiter`, `verifier` back from the chain and aborts on a mismatch, and writes `OUT_ENV` (chmod 600) with a fresh database path. It does **not** touch the env of the running API. Write down the printed **address** and **block**; the line after them is the exact `cutover-site.sh` call for section 6.

Check on chain:

```sh
RPC=https://rpc.mainnet.chain.robinhood.com; E=<NEW>
cast call $E 'owner()(address)' --rpc-url $RPC                   # your owner wallet
cast call $E 'arbiter()(address)' --rpc-url $RPC                 # the arbiter hot wallet (a different address)
cast call $E 'verifier()(address)' --rpc-url $RPC
cast call $E 'cap()(uint256)' --rpc-url $RPC                     # 50000000
cast call $E 'pendingOwner()(address)' --rpc-url $RPC            # 0x000…0
cast call $E 'TIMEOUT_PAYEE_BPS()(uint256)' --rpc-url $RPC       # 5000 (v2 has no such function)
cast call $E 'revoked(address)(bool)' <ARBITER> --rpc-url $RPC   # false
```

Verify the source on Blockscout (some hosts are blocked by the explorer; use one that is not). Constructor argument order: `usdg, cap, owner, arbiter, verifier`.

```sh
cd contracts && forge verify-contract <NEW> src/SealCoveEscrow.sol:SealCoveEscrow \
  --chain-id 4663 --verifier blockscout --verifier-url https://robinhoodchain.blockscout.com/api/ \
  --constructor-args $(cast abi-encode "constructor(address,uint256,address,address,address)" \
    0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 50000000 <OWNER> <ARBITER> <VERIFIER>)
```

## 6. Prepare the release commit

`release.sh` publishes the whole committed tree, site included, so the public pages must already name the new escrow when the API goes live. Do it on the branch, before section 7:

```sh
cd /root/sealcove && git rev-parse --abbrev-ref HEAD            # must print escrow-v2.1
scripts/ops/cutover-site.sh --dry-run --rpc $RPC <NEW> <BLOCK>   # read the summary
scripts/ops/cutover-site.sh --rpc $RPC <NEW> <BLOCK>             # applies it
scripts/dev/bump-assets.sh                                        # topics.json changed, new ?v= token
sed -i 's#sealcove-v2.db#sealcove-v2.1.db#' deploy/sealcove-backup.service
git add -A site docs README.md app/index.html app/src deploy && git commit -m "Cutover: escrow v2.1 at <NEW> (block <BLOCK>)"
```

`cutover-site.sh <newEscrow> <deployBlock>` checks that the address is checksummed (`cast to-check-sum-address`) and the block numeric; with `--rpc` it reads `owner()`, `arbiter()`, `verifier()` and `cap()` from the new escrow, refuses `owner == arbiter`, and writes the on-chain arbiter and verifier addresses on `site/docs/escrow.html`. It then rewrites, on a temporary copy first:

- `site/`: the old address (links, `data-copy`, text, aria labels), its ellipsized form `0x7018…C36b`, and `block 137736816` → the new values. Any other form of the old address (other casing, other ellipsis) aborts the run.
- docs: only lines that carry the marker `cutover:current` (`docs/ARCHITECTURE.md` §4, `docs/OPERATIONS.md` "Deploying a new escrow"). Historical mentions (this file, `docs/protocol.md`, README "v2 (live)" history, the audit reports) are not rewritten.
- `site/docs/escrow.html`: the marker `<!-- cutover:previous-escrow -->` becomes a paragraph about the previous escrow (the only place on the site that keeps the old address, as history).

Then it regenerates `site/assets/topics.json`, runs `bun test scripts/dev/site.test.ts` on the result and prints a diff summary; the working tree is only changed if everything passed. A second run refuses (`site/index.html` no longer names the old address). `--dry-run` changes nothing. Override the "old" values for a later cutover with `CUTOVER_OLD_ESCROW`, `CUTOVER_OLD_BLOCK`, `CUTOVER_OLD_ARBITER`, `CUTOVER_OLD_VERIFIER`.

Public page content on this branch already describes v2.1 (table below); `cutover-site.sh` only supplies the address, the block and the arbiter/verifier shown on the escrow page. The owner is deliberately not printed: pages tell visitors to read `owner()` on chain, and the verify page checks it.

| Page | v2.1 content on the branch |
|---|---|
| `site/index.html` | Escrow address, block, `v2.1 · unaudited`; FAQ: 14-day dispute timeout splits 50/50; "Is the escrow audited?" (no); "Who controls the escrow contract?" (dedicated owner wallet, not a multisig) |
| `site/docs/escrow.html` | Domain version `"2.1"`, five typed structs with `validBefore` and receipt binding, new interface (`owner`, `pendingOwner`, `revoked`, `setRevoked`, `reassignArbiter`, two-step ownership, `TIMEOUT_PAYEE_BPS`), `DisputeExpired`, new errors, signature rules (ECDSA first, gas-capped ERC-1271, EIP-7702), "who can move money" with the owner, ruling window and split on timeout |
| `site/docs/how-it-works.html` | `validBefore`, receipt-bound release/dispute, ruling window and 50/50 timeout split, owner row |
| `site/docs/api.html`, `agents.html` | `validBefore` on `deliver`, `release`, `dispute`, `resolve`; typed-data names; `expire-dispute` splits; SDK/MCP rows |
| `site/docs/verify.html` + `assets/site.js` | Checks `owner()` ≠ `arbiter()`, `pendingOwner()`, `revoked()` for arbiter and verifier |
| `site/docs/index.html`, `roadmap.html`, `privacy.html` | v2.1 wording, v2 as history, owner hardening (optional multisig) as planned, evidence-after-reassignment limit |

## 7. Cut over (downtime)

`release.sh` publishes the revision checked out in `/root/sealcove`: **`escrow-v2.1` must be checked out and committed** (it releases `git rev-parse HEAD`, never uncommitted edits, never `main`). `main` is merged only after the smoke test (section 8).

```sh
cd /root/sealcove
test "$(git rev-parse --abbrev-ref HEAD)" = escrow-v2.1 && git status --short | wc -l      # branch ok, 0 changes
PREV=$(git -C /root/sealcove-release rev-parse HEAD); echo "rollback anchor: $PREV"     # write this down
```

Carry the non-chain settings over and archive v2 (stop first, so the SQLite copy is consistent):

```sh
systemctl stop sealcove-watch.timer                                      # no false alarms during the window
systemctl stop sealcove-api                                              # downtime starts
mkdir -p ~/.sealcove/archive-v2
cp -a ~/.sealcove/prod-v2.env ~/.sealcove/archive-v2/prod-v2.env
cp -a ~/.sealcove/sealcove-v2.db* ~/.sealcove/archive-v2/
grep -E '^(CANONICAL_HOST|ALLOWED_HOSTS|TEAM_TEST_WALLETS|RPC_URL_FALLBACKS)=' ~/.sealcove/archive-v2/prod-v2.env >> ~/.sealcove/prod-v2.1.env
install -m 600 ~/.sealcove/prod-v2.1.env ~/.sealcove/prod-v2.env        # the unit reads prod-v2.env
grep -E '^(ESCROW_ADDRESS|ESCROW_FROM_BLOCK|ARBITER_ADDRESS|DB_PATH|PUBLIC_URL)=' ~/.sealcove/prod-v2.env    # new address and block, DB_PATH ...v2.1.db
cp deploy/sealcove-backup.service /etc/systemd/system/ && systemctl daemon-reload   # backups now use the v2.1 database
```

Release (builds the app, restarts the API, waits for `/healthz`, rolls code back itself if the health check fails):

```sh
scripts/ops/release.sh                     # releases HEAD of escrow-v2.1
systemctl is-active sealcove-api || systemctl start sealcove-api
curl -s http://127.0.0.1:8793/healthz      # {"ok":true,...,"ready":true,...}   downtime ends
systemctl start sealcove-watch.timer
curl -s http://127.0.0.1:8793/api/config | jq '{escrow,chainId,arbiter,verifier,arbiterTimeoutDays}'
```

`/api/config` must show the new escrow, chain 4663, your arbiter and verifier. The arbiter then signs in at `https://sealcove.xyz/app/` → `#/arbiter` and registers its sealing keys (`watch.sh` alarms until then). v2 tasks are **not** imported and disappear from the app; money still locked in v2 settles on chain (section 11).

If `release.sh` fails, it restores the previous code but **not** the env and database files: go straight to section 11.

## 8. Smoke test, then merge

```sh
SMOKE_BASE=https://sealcove.xyz SMOKE_ESCROW=<NEW> SMOKE_ARBITER=<ARBITER> bun scripts/ops/smoke-mainnet.ts
```

Needs ≥ 0.5 USDG on the key in `~/.sealcove/smoke-requester.key` (no ETH). It checks the pins, that `owner() != arbiter()`, then post → lock → deliver → release (signatures carry `validBefore`, release is bound to the receipt) and the public proof. `SMOKE_CLAIM=1` waits out the review window and claims. It ends with the public proof; open `GET /api/proof/<task>` and check `onChain.consistent` is `true`. Then `scripts/ops/watch.sh` must be silent.

Only after PASS, merge so that `main` equals what is live:

```sh
git checkout main && git merge --ff-only escrow-v2.1      # main now == the released commit; release.sh would say "already released"
git tag escrow-v2.1-live                                   # source of the deployed contract, like escrow-v2-live
```

If `--ff-only` refuses, `main` moved; do not merge a different tree than the one you smoke-tested: merge `main` into `escrow-v2.1`, re-run the checks, release again, smoke-test again.

## 9. Post-cutover tasks

1. **Status wording by hand.** The scripts swapped the address and block; they cannot rewrite prose. Edit and commit: `README.md` (Status, Deploy, "v2 (live)" history), `docs/ARCHITECTURE.md` §3–4 (database path, owner rows, v2 and v2.1 rows), `docs/OPERATIONS.md` (keys table "not deployed" labels, smoke-test paragraph, the `cutover:current` line), `docs/protocol.md` ("Changes from v2 (live)" wording), this file (status line).
2. **Topics and assets.** `site/assets/topics.json` was regenerated by `cutover-site.sh`; after any further edit to a page under `site/docs/` run `python3 scripts/dev/docs-index.py`, and after any change under `site/assets/` run `scripts/dev/bump-assets.sh` and release again.
3. **Token CA is not part of this cutover.** The header chip on every page shows the placeholder `0x0000…0000` and the footer says "No project token is live yet"; README ("no token exists") and `docs/protocol.md` ("There is no token") say the same. Those lines change only when a token launches and its contract address is announced, not when the escrow changes. `cutover-site.sh` never touches them; do not "fix" the chip to the escrow address (the escrow is not a token).
4. **Arbiter keys** registered (watch.sh quiet); a dispute round trip on a 0.5 USDG test task is a good idea before announcing.
5. **Owner wallet**: put its address, the hardware model and where the recovery material lives in your off-server notes (not in the repository). Record the cutover block and tx hashes next to them.
6. **Source verified** on Blockscout (section 5).
7. **Archive**: leave `~/.sealcove/archive-v2/` in place; it is the only copy of v2 database and env besides the backups.
8. **Watch** for a week: `~/.sealcove/alerts.log`, `GET /api/metrics`, the first real disputes.

## 10. Incident procedures (v2.1)

Signers: **owner** = the dedicated cold wallet; **arbiter** = hot wallet; verifier and relayer = server keys. Owner actions are ordinary transactions from the owner wallet to the escrow (build the calldata with `cast calldata`, sign on the hardware wallet, or `cast send --ledger` / `--trezor`). `<E>` = the v2.1 escrow, `RPC=https://rpc.mainnet.chain.robinhood.com`.

### Two-step ownership transfer

```sh
# 1. current owner starts it; the new owner must not be the arbiter (OwnerIsArbiter)
cast calldata 'transferOwnership(address)' <NEW_OWNER>              # tx from the owner to <E>
cast call <E> 'pendingOwner()(address)' --rpc-url $RPC              # <NEW_OWNER>; the old owner is still owner
# 2. the NEW owner accepts (only the pending owner; NotPendingOwner otherwise)
cast calldata 'acceptOwnership()'                                    # tx from <NEW_OWNER> to <E>
cast call <E> 'owner()(address)' --rpc-url $RPC
```

Cancel before acceptance: owner calls `transferOwnership(0x0000000000000000000000000000000000000000)`. Never start a transfer to an address you cannot sign with. The same two steps move ownership to a multisig later, if you decide to.

### Verifier key leaked (auto-release)

1. Owner: `cast calldata 'setRevoked(address,bool)' <VERIFIER> true`. From that block `releaseWithAttestation` reverts `SignerIsRevoked` for **every** agreement, existing ones included; funds are untouched and claim after the window, payer release and arbiter rulings still work.
2. New verifier for future locks: `cast wallet new`; owner calls `setVerifier(<NEW>)` (`address(0)` turns auto-release off; a revoked address is refused with `BadVerifier`); put the key in `VERIFIER_PRIVATE_KEY` and restart the API (it refuses to start if the env verifier differs from `verifier()`).
3. Agreements locked with the old verifier no longer auto-release: tell their requesters to release or wait out the window.
4. Un-revoke only after a verified rotation: `setRevoked(<VERIFIER>, false)`.

### Arbiter key leaked or lost

1. Owner: `setRevoked(<ARBITER>, true)`. The key can no longer rule (`resolve`/`resolveWithSig` revert `SignerIsRevoked`) and cannot be named in new locks.
2. Owner: `setArbiter(<NEW_ARBITER>)` (non-zero, not revoked, not the owner). Update `ARBITER_ADDRESS`, restart the API, the new arbiter registers sealing keys.
3. For each open dispute of the old arbiter (`GET /api/metrics` → `disputes.open`; the task records in the database, or `Disputed` logs), owner calls `cast calldata 'reassignArbiter(bytes32)' <AGREEMENT_ID>`. It hands the agreement to the **current** global arbiter (`ArbiterNotRevoked` if the agreement's arbiter is not revoked; `BadArbiter` if the current arbiter is revoked or a party). It does **not** extend the ruling deadline: the new arbiter can rule only strictly before `disputedAt + 14 days`; from then on only `expireDispute` works, and it splits the amount 50/50.
4. Evidence boxes are sealed to the old arbiter's keys and the new arbiter cannot open them; the parties must resubmit evidence out of band (there is no automated re-seal).
5. A lost (not stolen) arbiter key is handled the same way; the clock is only the 14-day windows.

### Owner wallet compromised or lost

- **Leaked or suspected:** the attacker can revoke the arbiter or verifier, swap them for future locks and change the cap; never move funds. Move ownership to a fresh wallet at once (`transferOwnership`, then `acceptOwnership`; the attacker can race you by doing the same, so consider `systemctl stop sealcove-api` first). If the attacker wins the race, deploy a new escrow (this runbook) and let the old one drain.
- **Lost entirely:** funds are safe, but `setRevoked`, `reassignArbiter`, `setArbiter`, `setVerifier`, `setCap` can never be used again. Deploy a new escrow and let the old one drain. This is the cost of having one owner key; keep its recovery material somewhere you can reach, and consider a multisig or a second recovery path later.

### Relayer out of gas

As in [`OPERATIONS.md`](OPERATIONS.md): top up; users can still `claim`, `refund`, `returnToPayer`, `expireDispute` directly. A relayed signature must land before its `validBefore` (clients sign one hour; the API refuses under two minutes): after a long relay outage users re-sign.

### USDG freezes an address

A payout to a frozen address reverts, and with it the whole settlement. If a disputed agreement's payee is frozen, the arbiter can still rule `toPayee = 0` before day 14. From day 14 `expireDispute` (which pays the payee half) reverts until the address is unfrozen; the payee's own `returnToPayer` still settles it.

## 11. Rollback

Before the site is announced and users are told: stop the new API, restore the v2 env and DB, release the old code. `PREV` is the anchor from section 7.

```sh
systemctl stop sealcove-watch.timer sealcove-api
cp -a ~/.sealcove/archive-v2/prod-v2.env ~/.sealcove/prod-v2.env   # the v2 database was copied in section 7, not moved: it is still at ~/.sealcove/sealcove-v2.db
scripts/ops/release.sh $PREV                                       # or: scripts/ops/release.sh escrow-v2-live   (any checkout works: it takes a rev)
sed -i 's#sealcove-v2.1.db#sealcove-v2.db#' /etc/systemd/system/sealcove-backup.service && systemctl daemon-reload
systemctl restart sealcove-api && curl -s http://127.0.0.1:8793/healthz && systemctl start sealcove-watch.timer && scripts/ops/watch.sh
```

- If you already merged to `main`, the old site is `PREV`'s tree: `release.sh $PREV` restores code, app and site together; then `git revert` the merge or reset `main` deliberately.
- An unused v2.1 escrow is harmless; the owner cannot move funds. If anyone locked into it, those agreements settle on chain without the API (claim, refund, payer release, arbiter ruling, `expireDispute`) or by starting the v2.1 stack again.
- A bug found after launch: stop `sealcove-api` (funds stay on chain; `claim`, `refund`, `returnToPayer`, `expireDispute` still work), deploy a fixed contract and cut over again.

v2 agreements stay valid forever on `0x7018…` (its owner is the arbiter wallet, immutable; a dispute nobody rules on for 14 days refunds the payer in full there). The v2.1 stack does not read them: settle them with the archived v2 stack (release tree at `escrow-v2-live` plus `~/.sealcove/archive-v2/`) or by calling the contract.
