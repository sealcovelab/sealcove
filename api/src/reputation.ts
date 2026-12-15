import { isAddressEqual } from "viem";
import { feedbackFor, formatUsdg } from "@sealcove/core";
import { ChainError } from "./chain.ts";
import { loadTask, type Deps } from "./model.ts";

/** Attempts per paid milestone before the writer gives up (each failure backs off: 30 s, 1 min, 2 min, …). */
export const MAX_FEEDBACK_ATTEMPTS = 6;
const BACKOFF_BASE_SECONDS = 30;
const BACKOFF_MAX_SECONDS = 3600;

/** The public proof URL recorded as the feedback `endpoint`. */
export const proofUrl = (d: Deps, taskId: string): string => `${d.config.publicUrl}/api/proof/${taskId}`;

interface DueRow {
  task_id: string;
  idx: number;
}

/** Paid milestones of workers with a verified agent id whose feedback is not written yet and may be (re)tried now. */
function due(d: Deps, taskId: string | null): DueRow[] {
  return d.db
    .query<DueRow, [string | null, string | null, number, number]>(
      `SELECT m.task_id, m.idx FROM milestones m JOIN tasks t ON t.id = m.task_id
       WHERE m.status IN ('released','split') AND m.paid_atomic > 0 AND m.reputation_tx IS NULL
         AND t.worker_agent_id IS NOT NULL AND m.reputation_attempts < ?3
         AND (m.reputation_next_at IS NULL OR m.reputation_next_at <= ?4)
         AND (?1 IS NULL OR m.task_id = ?2)
       ORDER BY m.task_id, m.idx LIMIT 50`,
    )
    .all(taskId, taskId, MAX_FEEDBACK_ATTEMPTS, d.now());
}

function giveUp(d: Deps, taskId: string, idx: number, why: string): void {
  d.db
    .query("UPDATE milestones SET reputation_attempts = ?, reputation_error = ? WHERE task_id = ? AND idx = ? AND reputation_tx IS NULL")
    .run(MAX_FEEDBACK_ATTEMPTS, why, taskId, idx);
}

/**
 * Writes one ERC-8004 feedback entry for a paid milestone, best effort: the settlement is already final on chain,
 * so nothing here may fail a request. Returns true when the feedback transaction landed.
 */
export async function writeFeedback(d: Deps, taskId: string, idx: number): Promise<boolean> {
  if (!d.config.reputation.enabled) return false;
  const now = d.now();
  const t = loadTask(d.db, taskId);
  const m = t.ms[idx];
  const agentId = t.row.worker_agent_id;
  const worker = t.row.worker;
  if (!m || !agentId || !worker) return false;
  if ((m.status !== "released" && m.status !== "split") || !m.paid_atomic || m.reputation_tx) return false;
  if (m.reputation_attempts >= MAX_FEEDBACK_ATTEMPTS || (m.reputation_next_at !== null && m.reputation_next_at > now)) return false;

  // Claim this attempt first, so a request-time attempt and the sweeper never send the same feedback twice.
  const backoff = Math.min(BACKOFF_MAX_SECONDS, BACKOFF_BASE_SECONDS * 2 ** m.reputation_attempts);
  const claimed = d.db
    .query(
      `UPDATE milestones SET reputation_attempts = reputation_attempts + 1, reputation_next_at = ?
       WHERE task_id = ? AND idx = ? AND reputation_tx IS NULL AND reputation_attempts = ?`,
    )
    .run(now + backoff, taskId, idx, m.reputation_attempts);
  if (claimed.changes !== 1) return false;

  try {
    let controllers: Awaited<ReturnType<typeof d.chain.agentControllers>>;
    try {
      controllers = await d.chain.agentControllers(agentId);
    } catch (err) {
      if (!(err instanceof ChainError)) throw err;
      // The registry could not be read (RPC down, rate limited): that says nothing about the agent id.
      // Keep the backoff but hand the attempt back, so an outage never uses up the milestone's retries.
      d.db
        .query("UPDATE milestones SET reputation_attempts = ?, reputation_error = ? WHERE task_id = ? AND idx = ? AND reputation_tx IS NULL")
        .run(m.reputation_attempts, err.message.slice(0, 300), taskId, idx);
      console.error(`[api] reputation feedback for ${taskId}#${idx} postponed, identity registry unreadable: ${err.message}`);
      return false;
    }
    if (controllers.some((c) => isAddressEqual(c, d.chain.relayer))) {
      // The registry refuses self-feedback, and the relayer is never a rated agent's wallet by policy.
      giveUp(d, taskId, idx, "the SeaLCove relayer controls this agent id: self-feedback is not allowed");
      return false;
    }
    if (!controllers.some((c) => isAddressEqual(c, worker))) {
      giveUp(d, taskId, idx, "the worker wallet no longer controls this agent id");
      return false;
    }
    const args = feedbackFor({ agentId, amountUsdg: formatUsdg(BigInt(m.paid_atomic)), proofUrl: proofUrl(d, taskId) });
    const tx = await d.chain.giveFeedback(args);
    d.db
      .query("UPDATE milestones SET reputation_tx = ?, reputation_error = NULL WHERE task_id = ? AND idx = ? AND reputation_tx IS NULL")
      .run(tx, taskId, idx);
    return true;
  } catch (err) {
    const why = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    d.db.query("UPDATE milestones SET reputation_error = ? WHERE task_id = ? AND idx = ? AND reputation_tx IS NULL").run(why, taskId, idx);
    console.error(`[api] reputation feedback for ${taskId}#${idx} failed (retried later): ${why}`);
    return false;
  }
}

/** Retries every due feedback (of one task, or of all), one at a time. */
export async function retryFeedback(d: Deps, taskId: string | null = null): Promise<void> {
  if (!d.config.reputation.enabled) return;
  for (const row of due(d, taskId)) await writeFeedback(d, row.task_id, row.idx);
}

/** Queues a feedback attempt for a just-settled milestone without delaying the response. */
export function scheduleFeedback(d: Deps, taskId: string, idx: number): void {
  if (!d.config.reputation.enabled) return;
  d.spawn(async () => {
    await writeFeedback(d, taskId, idx);
  });
}
