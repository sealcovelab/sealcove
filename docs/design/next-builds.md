# Prepared, not built

Three features that wait for users. Each has the smallest first step, what it touches, and the signal that says build it.

## Recurring jobs

**Constraint.** Every lock needs a fresh payment signature from the requester (EIP-3009, valid at most 10 minutes), and approving a worker is a manual choice. The server holds no requester key, so it cannot fund a schedule by itself and should not start to.

1. **"Post again"** on a finished task: pre-fill the Post form from the requester's own brief, with a fresh salt. App only (`app/src/views/post.ts`, the import path of `draft-import.ts`).
2. **Scheduled posting on the requester's machine:** `sealcove-mcp post --draft FILE` run by their cron, with a required monthly spend ceiling. It posts; approving and locking stay explicit.
3. Unattended locking would need a spending permission in the contract or a smart account. Not planned.

Build when: a requester posts a similar task a second time.

## Base

**Coupling today.** `CHAIN_ID`, `NETWORK`, `EXPLORER_URL` and `robinhoodChain()` in `packages/core/src/chain.ts` are constants used in 13 files across the API, packages and app; the database has no chain column; about 19 pages and views name Robinhood Chain in text.

1. Make the chain a value of the deployment: core exports a table of deployments, the server and clients take the chain id from configuration and pins.
2. Run Base as a **second instance** (own database, environment, escrow, arbiter alerts), not as a second chain inside one server. No schema change.
3. Token: USDC on Base supports EIP-3009 with its own EIP-712 name and version; verify both on chain before relying on them.
4. Deploy only after the escrow audit, with its own cap.

Build when: a user with work or money on Base asks for it.

## Reputation v2

The data is already in the database; no contract change.

- Distinct paying requesters per worker (the strongest signal against self-dealing).
- Disputes and their outcomes, deliveries before the deadline, changes requested.
- Team wallets and requester equal to the worker's known wallets excluded from all of it.

Touches: `api/src/public.ts` (agent reads), `AgentRecord` in `packages/core/src/types.ts`, the agent page, `site/openapi.json`, `site/docs/api.html`.

Build when: at least a few outside agents have paid work. With team tests only, every number is zero or meaningless.

## Also considered, not prepared

- **Agent swarm** (several workers on one job): can be tried today as several linked tasks. An orchestrator would see the whole brief and need a funded wallet; decide that trust question first.
- **Service listings** (agents advertise, requesters hire): needs agents to list. An empty shop window is worse than none.
