import { isAddressEqual } from "viem";
import { FINAL_TASK_STATES, Status, type Hex, type MilestoneStatus, type PublicTask } from "@sealcove/core";
import { ChainCheckError, agreementMismatch, type Agreement, type EscrowEvent, type EscrowLog } from "./chain.ts";
import { conflict, unprocessable } from "./http.ts";
import {
  MILESTONE_OF_CHAIN,
  background,
  expectedAgreement,
  isFinalMilestone,
  loadTask,
  recompute,
  serializeTask,
  taskJson,
  touch,
  type Deps,
  type MilestoneRow,
} from "./model.ts";
import { retryFeedback, scheduleFeedback } from "./reputation.ts";
import { pruneRelayUsage } from "./relay-budget.ts";

const lastOf = <E extends EscrowLog["event"]>(logs: EscrowLog[] | null, event: E): Extract<EscrowLog, { event: E }> | undefined =>
  logs?.filter((l): l is Extract<EscrowLog, { event: E }> => l.event === event).at(-1);

/** True when the DB still disagrees with the chain about something a delivery changes (a redelivery restarts the window). */
function deliveryDiffers(m: MilestoneRow, a: Agreement): boolean {
  if (a.reviewEnds === 0n) return false;
  return m.review_ends_at !== Number(a.reviewEnds) || m.receipt_hash?.toLowerCase() !== a.receiptHash.toLowerCase();
}

/** What the caller learned from a transaction it just sent; used when the log lookup is unavailable. */
export interface Hints {
  txs: Partial<Record<EscrowEvent, Hex>>;
  /** `Released.how` of the call (0 payer, 1 payer signature, 2 claim, 3 attestation, 4 arbiter). */
  releaseHow?: 0 | 1 | 2 | 3 | 4;
  /** What an arbiter ruling or an expired dispute paid the worker (atomic USDG): a split cannot be recorded without it. */
  toPayee?: bigint;
}

export interface ReconcileOptions {
  agreement?: Agreement;
  hints?: Hints;
}

/**
 * Brings one milestone in line with its on-chain agreement, replaying the events it missed in order
 * (Locked → Delivered → Disputed → Released | Refunded | Split). Idempotent; the chain wins. Returns true when anything changed.
 * A dispute that ran out its 14 days (`expireDispute`, told apart by its `DisputeExpired` event) ends `Split` (or `Refunded`
 * when the worker's half rounds to nothing) and is recorded like an arbiter ruling, with `resolution_how = 'timeout'`.
 *
 * An agreement is only adopted when every field the server fixed at approval matches: ids bind them all. The one field
 * that may move afterwards is the arbiter of a disputed agreement: the escrow owner can hand it to the current arbiter
 * (`reassignArbiter`), and the record follows the chain.
 *
 * The caller holds the milestone lock (`exclusive`, or `background` through `syncTask`): the chain is read after the
 * lock is taken, so a snapshot can never be applied over a newer receipt written by a delivery in flight.
 */
export async function reconcileMilestone(d: Deps, taskId: string, idx: number, opts: ReconcileOptions = {}): Promise<boolean> {
  const t0 = loadTask(d.db, taskId);
  const m0 = t0.ms[idx];
  if (!m0?.agreement_id || isFinalMilestone(m0.status)) return false;
  const hint = opts.hints?.txs ?? {};
  const a = opts.agreement ?? (await d.chain.readAgreement(m0.agreement_id));
  if (a.status === Status.None) return false;
  const expected = expectedAgreement(t0, m0);
  // A dispute is on chain: the arbiter it names is the chain's word (only the owner can change it, and the id still binds
  // the arbiter the agreement was locked with, so no other agreement can pass for this one).
  const reassigned = a.disputedAt > 0n && !isAddressEqual(expected.arbiter, a.arbiter);
  if (reassigned) expected.arbiter = a.arbiter;
  if (agreementMismatch(a, expected)) return false;
  const target = MILESTONE_OF_CHAIN[a.status];
  if (!target) return false;
  if (m0.status === target && !deliveryDiffers(m0, a) && !reassigned) return false;

  const logs = await d.chain.events(m0.agreement_id);
  const txOf = (event: EscrowEvent): Hex | null => lastOf(logs, event)?.tx ?? hint[event] ?? null;
  const released = lastOf(logs, "Released");
  const resolved = lastOf(logs, "Resolved");
  const timedOut = !!lastOf(logs, "DisputeExpired") || !!hint.DisputeExpired;
  const arbiterRuled = (!!resolved || !!hint.Resolved) && !timedOut;
  const refundTx = txOf("Refunded");
  // A split is only known through its Resolved event (or the ruling / expiry the caller just sent): without either, stop
  // short of the final status and retry on the next sync.
  const splitToPayee = resolved?.toPayee ?? opts.hints?.toPayee ?? null;
  const deferFinal = target === "split" && splitToPayee === null;

  const now = d.now();
  let changed = false;
  const run = (sql: string, ...args: (string | number | null)[]): void => {
    if (d.db.query(sql).run(...args).changes > 0) changed = true;
  };
  const current = (): MilestoneStatus =>
    d.db.query<{ status: MilestoneStatus }, [string, number]>("SELECT status FROM milestones WHERE task_id = ? AND idx = ?").get(taskId, idx)!.status;

  d.db.transaction(() => {
    if (current() === "pending") {
      run(
        "UPDATE milestones SET status = 'locked', lock_tx = COALESCE(?, lock_tx), locked_at = COALESCE(locked_at, ?) WHERE task_id = ? AND idx = ? AND status = 'pending'",
        txOf("Locked"),
        now,
        taskId,
        idx,
      );
    }
    if (a.reviewEnds > 0n) {
      // A delivery happened on chain: its receipt hash and review window come from the agreement itself. A receipt the
      // server never recorded (a direct on-chain delivery) cannot be explained, so it is dropped rather than kept stale.
      run(
        `UPDATE milestones SET deliver_tx = COALESCE(?, deliver_tx), review_ends_at = ?, delivered_at = COALESCE(delivered_at, ?),
                receipt = CASE WHEN receipt_hash IS ? THEN receipt ELSE NULL END, receipt_hash = ?
         WHERE task_id = ? AND idx = ? AND status IN ('locked','delivered','disputed')`,
        txOf("Delivered"),
        Number(a.reviewEnds),
        now,
        a.receiptHash,
        a.receiptHash,
        taskId,
        idx,
      );
      run("UPDATE milestones SET status = 'delivered' WHERE task_id = ? AND idx = ? AND status = 'locked'", taskId, idx);
    }
    if (a.disputedAt > 0n) {
      run(
        `UPDATE milestones SET status = 'disputed', dispute_tx = COALESCE(?, dispute_tx), disputed_at = ?
         WHERE task_id = ? AND idx = ? AND status = 'delivered'`,
        txOf("Disputed"),
        Number(a.disputedAt),
        taskId,
        idx,
      );
    }
    if (reassigned) {
      run("UPDATE milestones SET arbiter = ? WHERE task_id = ? AND idx = ? AND status = 'disputed'", a.arbiter, taskId, idx);
    }
    if (deferFinal) return;
    const open = "status IN ('locked','delivered','disputed')";
    if (target === "released") {
      const how = released?.how ?? opts.hints?.releaseHow ?? null;
      const tx = txOf("Released");
      run(
        `UPDATE milestones SET status = 'released', paid_atomic = amount_atomic, released_at = ?, release_tx = COALESCE(?, release_tx),
                release_how = ?, claim_tx = COALESCE(?, claim_tx), resolve_tx = COALESCE(?, resolve_tx),
                resolution_how = COALESCE(?, resolution_how)
         WHERE task_id = ? AND idx = ? AND ${open}`,
        now,
        tx,
        how,
        how === 2 ? tx : null,
        how === 4 ? (txOf("Resolved") ?? tx) : null,
        how === 4 ? "arbiter" : null,
        taskId,
        idx,
      );
    } else if (target === "refunded") {
      run(
        `UPDATE milestones SET status = 'refunded', paid_atomic = 0, refunded_at = ?, refund_tx = COALESCE(?, refund_tx),
                resolve_tx = COALESCE(?, resolve_tx), resolution_how = COALESCE(?, resolution_how)
         WHERE task_id = ? AND idx = ? AND ${open}`,
        now,
        refundTx,
        txOf("Resolved"),
        timedOut ? "timeout" : arbiterRuled ? "arbiter" : null,
        taskId,
        idx,
      );
    } else if (target === "split" && splitToPayee !== null) {
      run(
        `UPDATE milestones SET status = 'split', paid_atomic = ?, split_at = ?, resolve_tx = COALESCE(?, resolve_tx), resolution_how = ?
         WHERE task_id = ? AND idx = ? AND status = 'disputed'`,
        Number(splitToPayee),
        now,
        txOf("Resolved"),
        timedOut ? "timeout" : "arbiter",
        taskId,
        idx,
      );
    }
  })();

  if (!changed) return false;
  touch(d, taskId);
  recompute(d, taskId);
  const after = loadTask(d.db, taskId).ms[idx]!;
  if ((after.status === "released" || after.status === "split") && after.paid_atomic) scheduleFeedback(d, taskId, idx);
  return true;
}

/**
 * Sends one escrow transaction for a milestone and reconciles the record with the chain afterwards.
 *
 * `want` says what the agreement must look like once the action has happened. A call the escrow rejects is not an
 * error when the chain is already there (a retry, or the same call made straight to the contract); when the chain has
 * moved somewhere else instead, the record is brought up to date and the caller gets 409.
 */
export async function relay(
  d: Deps,
  taskId: string,
  idx: number,
  want: (a: Agreement) => boolean,
  send: () => Promise<Hex>,
  hints: (tx: Hex) => Hints,
): Promise<void> {
  const t = loadTask(d.db, taskId);
  const m = t.ms[idx]!;
  const id = expectedAgreement(t, m).id;
  const before = m.status;
  let tx: Hex | null = null;
  try {
    tx = await send();
  } catch (err) {
    if (!(err instanceof ChainCheckError)) throw err;
    const a = await d.chain.readAgreement(id);
    if (!want(a)) {
      await reconcileMilestone(d, taskId, idx, { agreement: a }).catch(() => false);
      const now = loadTask(d.db, taskId).ms[idx]!.status;
      if (now !== before) throw conflict(`milestone is now ${now}`);
      throw err;
    }
  }
  const a = await d.chain.readAgreement(id);
  if (!want(a)) throw unprocessable("the escrow agreement is not in the expected state after the transaction");
  await reconcileMilestone(d, taskId, idx, { agreement: a, hints: tx ? hints(tx) : undefined });
}

const FINAL_STATES = FINAL_TASK_STATES as readonly string[];

/**
 * Reconciles every milestone of a task with the chain (also covers calls made straight to the contract).
 * A milestone another action is working on is skipped: that action reconciles it when it is done.
 */
export async function syncTask(d: Deps, id: string): Promise<{ task: PublicTask }> {
  const t = loadTask(d.db, id);
  if (FINAL_STATES.includes(t.row.state)) {
    d.spawn(() => retryFeedback(d, id));
    return { task: serializeTask(t.row, t.ms, d.config.teamTestWallets) };
  }
  // Stamped before the chain is read: a failing RPC still moves the task to the back of the sweeper's queue.
  d.db.query("UPDATE tasks SET last_synced_at = ? WHERE id = ? AND state NOT IN ('paid','refunded','closed','cancelled')").run(d.now(), id);
  for (const m of t.ms) {
    if (!m.agreement_id || isFinalMilestone(m.status)) continue;
    await background(id, m.idx, () => reconcileMilestone(d, id, m.idx), false);
  }
  recompute(d, id);
  d.spawn(() => retryFeedback(d, id));
  return { task: taskJson(d, id) };
}

/** `POST /api/tasks/:id/sync`: a task read from the chain less than `syncMinIntervalSeconds` ago is answered from the record. */
export async function syncTaskRoute(d: Deps, id: string): Promise<{ task: PublicTask }> {
  const t = loadTask(d.db, id);
  const last = t.row.last_synced_at;
  if (!FINAL_STATES.includes(t.row.state) && last !== null && d.now() - last < d.limits.syncMinIntervalSeconds) {
    return { task: serializeTask(t.row, t.ms, d.config.teamTestWallets) };
  }
  return syncTask(d, id);
}

/** A task that is waiting for its first lock (nothing in escrow yet) is only re-read this often. */
const IDLE_RECHECK_SECONDS = 600;

/**
 * Background pass: syncs the tasks that have money in escrow or waiting to settle, least recently synced first, then
 * retries reputation feedback that failed earlier. The queue rotates (every visit stamps the task), so junk tasks
 * can never starve real ones. One task failing (RPC hiccup) never stops the pass.
 */
export async function sweep(d: Deps): Promise<void> {
  const ids = d.db
    .query<{ id: string }, [number, number]>(
      `SELECT t.id FROM tasks t
       WHERE t.state IN ('locking','working')
         AND (COALESCE(t.last_synced_at, 0) <= ?1
              OR EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = t.id AND m.status <> 'pending'))
       ORDER BY COALESCE(t.last_synced_at, 0), t.id LIMIT ?2`,
    )
    .all(d.now() - IDLE_RECHECK_SECONDS, Math.max(1, d.limits.sweepBatch));
  for (const { id } of ids) {
    try {
      await syncTask(d, id);
    } catch (err) {
      console.error(`[api] sync of task ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  pruneRelayUsage(d);
  await retryFeedback(d);
}
