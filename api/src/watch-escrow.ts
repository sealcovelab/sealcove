import type { Database } from "bun:sqlite";
import { collectLogs, type EscrowChain } from "./chain.ts";

/** Blocks re-read on every pass, counting the last one already processed. See `pass()`. */
const OVERLAP_BLOCKS = 2n;
/** Most blocks one pass reads; a longer backlog (after an outage) is worked off over the next passes. */
const MAX_SPAN = 2_000n;
/** Smallest span a failing range is split down to before the failure is reported. */
const MIN_SPAN = 8n;
/** Distinct tasks synced per pass; the rest wait for the next one. */
const MAX_TASKS_PER_PASS = 50;
/** A task whose sync keeps failing is dropped after this many passes: the sweeper still reaches it. */
const MAX_TASK_ATTEMPTS = 3;
/** SQLite's host-parameter limit is far above this; the chunk only keeps one statement small. */
const ID_CHUNK = 500;

export interface EscrowWatcherOptions {
  db: Database;
  chain: Pick<EscrowChain, "blockNumber" | "escrowLogs">;
  /** Syncs one task with the chain like a sweeper visit (`App.syncTask`); rejects when it cannot. */
  syncTask: (taskId: string) => Promise<void>;
  log?: (message: string) => void;
  maxTasksPerPass?: number;
  maxSpan?: bigint;
}

export interface EscrowWatcher {
  /** One pass: read the escrow's new logs, then sync the tasks they concern. Never throws; a pass already running is joined. */
  pass(): Promise<void>;
}

/**
 * Notices changes that happen only on chain (a `claim`, `expireDispute` or `refund` called straight on the escrow, an
 * arbiter ruling sent from outside the API) within one interval instead of waiting for the sweeper. Every escrow event of
 * an agreement carries its id as topic 1, so a log maps to the task through `milestones.agreement_id`, and that task is
 * synced with the same per-task sync the sweeper uses. That sync holds the per-milestone background lock and applies
 * status-guarded updates, so a watcher visit can neither race a request handler nor apply a transition twice.
 */
export function createEscrowWatcher(o: EscrowWatcherOptions): EscrowWatcher {
  const log = o.log ?? ((m) => console.error(m));
  const maxTasks = o.maxTasksPerPass ?? MAX_TASKS_PER_PASS;
  const maxSpan = o.maxSpan ?? MAX_SPAN;
  /** Last block whose logs were read; null until the first pass, which starts at the head (the sweeper covers history). */
  let cursor: bigint | null = null;
  /** Tasks waiting for a sync → failed attempts so far. Insertion order is the order they were noticed in. */
  const queue = new Map<string, number>();
  /** Logs already acted on, keyed by agreement and block hash, so the re-read overlap does not sync a task twice. */
  const seen = new Map<string, bigint>();
  let failing = false;
  let running: Promise<void> | null = null;

  /** The tasks that own these agreements, in the order the agreements were given (the order the events were mined in). */
  const tasksOf = (agreementIds: string[]): string[] => {
    const taskOf = new Map<string, string>();
    for (let i = 0; i < agreementIds.length; i += ID_CHUNK) {
      const chunk = agreementIds.slice(i, i + ID_CHUNK);
      const rows = o.db
        .query<{ agreement_id: string; task_id: string }, string[]>(`SELECT agreement_id, task_id FROM milestones WHERE agreement_id IN (${chunk.map(() => "?").join(",")})`)
        .all(...chunk);
      for (const r of rows) taskOf.set(r.agreement_id, r.task_id);
    }
    return agreementIds.flatMap((id) => taskOf.get(id) ?? []);
  };

  async function readLogs(): Promise<void> {
    const head = await o.chain.blockNumber();
    cursor ??= head;
    // Blocks near the head can still be replaced by a reorg, and a log can be mined between our read of the head and
    // the node indexing it. Re-reading the last OVERLAP_BLOCKS blocks makes both harmless: syncing a task is idempotent,
    // and `seen` keeps an unchanged log from being acted on twice.
    const from = cursor >= OVERLAP_BLOCKS - 1n ? cursor - (OVERLAP_BLOCKS - 1n) : 0n;
    const to = head < from + maxSpan ? head : from + maxSpan - 1n;
    const logs = await collectLogs((a, b) => o.chain.escrowLogs(a, b), from, to, { minSpan: MIN_SPAN });
    const fresh = new Set<string>();
    for (const l of logs) {
      const key = `${l.agreementId}:${l.blockHash}`;
      if (seen.has(key)) continue;
      seen.set(key, l.blockNumber);
      fresh.add(l.agreementId);
    }
    for (const taskId of tasksOf([...fresh])) if (!queue.has(taskId)) queue.set(taskId, 0);
    // Only after the logs are safely queued: a failed read above leaves the cursor where it was.
    if (to > cursor) cursor = to;
    for (const [key, block] of seen) if (block < cursor - (OVERLAP_BLOCKS - 1n)) seen.delete(key);
  }

  async function syncQueued(): Promise<void> {
    for (const taskId of [...queue.keys()].slice(0, maxTasks)) {
      const attempts = queue.get(taskId)!;
      queue.delete(taskId);
      try {
        await o.syncTask(taskId);
      } catch (err) {
        log(`[api] escrow watcher: sync of task ${taskId} failed: ${err instanceof Error ? err.message : String(err)}`);
        if (attempts + 1 < MAX_TASK_ATTEMPTS) queue.set(taskId, attempts + 1);
      }
    }
  }

  async function run(): Promise<void> {
    try {
      await readLogs();
      if (failing) log("[api] escrow watcher: reading the escrow logs works again");
      failing = false;
    } catch (err) {
      // One line per outage, not per tick: the cursor stays, so the next successful read covers everything missed.
      if (!failing) log(`[api] escrow watcher: reading the escrow logs failed (retrying every pass): ${err instanceof Error ? err.message : String(err)}`);
      failing = true;
    }
    await syncQueued();
  }

  return {
    pass() {
      running ??= run().finally(() => {
        running = null;
      });
      return running;
    },
  };
}
