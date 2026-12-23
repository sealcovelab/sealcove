import { formatUsdg } from "@sealcove/core";
import { MAX_FEEDBACK_ATTEMPTS } from "./reputation.ts";
import { arbiterKeys } from "./disputes.ts";
import { medianHours } from "./public.ts";
import type { Deps } from "./model.ts";
import { teamSql } from "./team.ts";
import { relayRefusals } from "./relay-budget.ts";

const TTL_SECONDS = 30;

const TASK_STATES = ["open", "locking", "working", "paid", "refunded", "closed", "cancelled"] as const;
const MILESTONE_STATUSES = ["locked", "delivered", "disputed", "released", "refunded", "split"] as const;

/** Public aggregates only: counts, sums and medians. No wallet, task, box or secret ever appears here. */
export interface Metrics {
  generatedAt: number;
  tasks: Record<"posted" | (typeof TASK_STATES)[number], number>;
  milestones: Record<(typeof MILESTONE_STATUSES)[number], number>;
  money: { lockedUsdg: string; paidUsdg: string; refundedUsdg: string };
  disputes: { opened: number; open: number; resolved: number; byArbiter: number; expired: number; splits: number; fullToWorker: number; fullToRequester: number };
  releases: { byPayer: number; byClaim: number; byAttestation: number; byArbiter: number };
  timing: { medianLockToReleaseHours: number | null; medianDeliveryToReleaseHours: number | null; medianDisputeToResolutionHours: number | null };
  reputation: { enabled: boolean; written: number; pending: number };
  people: { requesters: number; agents: number };
  /** Team-test activity (tasks between wallets the SeaLCove team runs): a public aggregate inside the totals above. */
  teamTest: { tasks: Record<"posted" | (typeof TASK_STATES)[number], number>; paidUsdg: string };
  /** True once the arbiter wallet has registered its sealing keys: without them no dispute can be opened. */
  arbiterKeyRegistered: boolean;
  /** Webhook delivery queue: counts only, never an address or a URL. */
  webhooks: {
    active: number;
    switchedOff: number;
    /** Events waiting to be delivered (including those backing off before a retry). */
    pending: number;
    /** Pending events that were due more than OVERDUE_SECONDS ago: the delivery pass is not keeping up. */
    overdue: number;
    /** How long the longest-waiting due event has waited, in seconds; null when nothing is due. */
    oldestDueSeconds: number | null;
    /** Events given up on in the last 24 hours. */
    failedLast24h: number;
  };
  /** Gas the server pays: transactions relayed for wallets in the last 24 hours, and the requests the per-wallet budget refused since the process started. */
  relay: { txsLast24h: number; refusals: number };
}

/** A due event older than this is a sign the webhook pass has stopped (a healthy one runs every few seconds). */
const OVERDUE_SECONDS = 120;

const usdg = (atomic: number | null): string => formatUsdg(BigInt(atomic ?? 0));

export function computeMetrics(d: Deps): Metrics {
  const taskCounts = Object.fromEntries(
    d.db.query<{ state: string; n: number }, []>("SELECT state, COUNT(*) AS n FROM tasks GROUP BY state").all().map((r) => [r.state, r.n]),
  );
  const tasks = { posted: 0 } as Metrics["tasks"];
  for (const s of TASK_STATES) {
    tasks[s] = taskCounts[s] ?? 0;
    tasks.posted += tasks[s];
  }
  const statusCounts = Object.fromEntries(
    d.db.query<{ status: string; n: number }, []>("SELECT status, COUNT(*) AS n FROM milestones GROUP BY status").all().map((r) => [r.status, r.n]),
  );
  const milestones = Object.fromEntries(MILESTONE_STATUSES.map((s) => [s, statusCounts[s] ?? 0])) as Metrics["milestones"];

  const sums = d.db
    .query<{ locked: number | null; paid: number | null; refunded: number | null }, []>(
      `SELECT SUM(amount_atomic) FILTER (WHERE status IN ('locked','delivered','disputed')) AS locked,
              SUM(paid_atomic) FILTER (WHERE status IN ('released','split')) AS paid,
              SUM(amount_atomic - paid_atomic) FILTER (WHERE status IN ('refunded','split')) AS refunded
       FROM milestones`,
    )
    .get()!;
  const disputes = d.db
    .query<Metrics["disputes"], []>(
      `SELECT COUNT(*) FILTER (WHERE disputed_at IS NOT NULL) AS opened,
              COUNT(*) FILTER (WHERE status = 'disputed') AS open,
              COUNT(*) FILTER (WHERE disputed_at IS NOT NULL AND status <> 'disputed') AS resolved,
              COUNT(*) FILTER (WHERE resolution_how = 'arbiter') AS byArbiter,
              COUNT(*) FILTER (WHERE resolution_how = 'timeout') AS expired,
              COUNT(*) FILTER (WHERE status = 'split') AS splits,
              COUNT(*) FILTER (WHERE resolution_how = 'arbiter' AND status = 'released') AS fullToWorker,
              COUNT(*) FILTER (WHERE resolution_how = 'arbiter' AND status = 'refunded') AS fullToRequester
       FROM milestones`,
    )
    .get()!;
  const releases = d.db
    .query<Metrics["releases"], []>(
      `SELECT COUNT(*) FILTER (WHERE release_how IN (0, 1)) AS byPayer,
              COUNT(*) FILTER (WHERE release_how = 2) AS byClaim,
              COUNT(*) FILTER (WHERE release_how = 3) AS byAttestation,
              COUNT(*) FILTER (WHERE release_how = 4) AS byArbiter
       FROM milestones WHERE status = 'released'`,
    )
    .get()!;
  const spans = (sql: string): number[] => d.db.query<{ s: number }, []>(sql).all().map((r) => r.s);
  const timing = {
    medianLockToReleaseHours: medianHours(
      spans("SELECT released_at - locked_at AS s FROM milestones WHERE status = 'released' AND released_at IS NOT NULL AND locked_at IS NOT NULL"),
    ),
    medianDeliveryToReleaseHours: medianHours(
      spans("SELECT released_at - delivered_at AS s FROM milestones WHERE status = 'released' AND released_at IS NOT NULL AND delivered_at IS NOT NULL"),
    ),
    medianDisputeToResolutionHours: medianHours(
      spans(
        `SELECT COALESCE(released_at, refunded_at, split_at) - disputed_at AS s FROM milestones
         WHERE disputed_at IS NOT NULL AND status IN ('released','refunded','split')`,
      ),
    ),
  };
  const reputation = d.db
    .query<{ written: number; pending: number }, [number]>(
      `SELECT COUNT(*) FILTER (WHERE m.reputation_tx IS NOT NULL) AS written,
              COUNT(*) FILTER (WHERE m.reputation_tx IS NULL AND m.status IN ('released','split') AND m.paid_atomic > 0
                                 AND t.worker_agent_id IS NOT NULL AND m.reputation_attempts < ?) AS pending
       FROM milestones m JOIN tasks t ON t.id = m.task_id`,
    )
    .get(MAX_FEEDBACK_ATTEMPTS)!;
  const people = d.db
    .query<Metrics["people"], []>(
      `SELECT (SELECT COUNT(DISTINCT requester) FROM tasks) AS requesters,
              (SELECT COUNT(DISTINCT t.worker) FROM tasks t
                 WHERE EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = t.id AND m.locked_at IS NOT NULL)) AS agents`,
    )
    .get()!;
  const only = teamSql(d.config.teamTestWallets, "t");
  const teamCounts = Object.fromEntries(
    d.db.query<{ state: string; n: number }, []>(`SELECT t.state AS state, COUNT(*) AS n FROM tasks t WHERE ${only} GROUP BY t.state`).all().map((r) => [r.state, r.n]),
  );
  const teamTasks = { posted: 0 } as Metrics["teamTest"]["tasks"];
  for (const s of TASK_STATES) {
    teamTasks[s] = teamCounts[s] ?? 0;
    teamTasks.posted += teamTasks[s];
  }
  const teamPaid = d.db
    .query<{ paid: number | null }, []>(
      `SELECT SUM(m.paid_atomic) AS paid FROM milestones m JOIN tasks t ON t.id = m.task_id WHERE m.status IN ('released','split') AND ${only}`,
    )
    .get()!;
  const now = d.now();
  const webhooks = d.db
    .query<Metrics["webhooks"], [number, number, number]>(
      `SELECT (SELECT COUNT(*) FROM webhooks WHERE active = 1) AS active,
              (SELECT COUNT(*) FROM webhooks WHERE active = 0) AS switchedOff,
              (SELECT COUNT(*) FROM notify_events e JOIN webhooks w ON w.address = e.address AND w.active = 1
                 WHERE e.webhook = 1 AND e.delivered_at IS NULL AND e.failed_at IS NULL) AS pending,
              (SELECT COUNT(*) FROM notify_events e JOIN webhooks w ON w.address = e.address AND w.active = 1
                 WHERE e.webhook = 1 AND e.delivered_at IS NULL AND e.failed_at IS NULL AND e.next_at <= ?1 - ?3) AS overdue,
              (SELECT ?1 - MIN(e.next_at) FROM notify_events e JOIN webhooks w ON w.address = e.address AND w.active = 1
                 WHERE e.webhook = 1 AND e.delivered_at IS NULL AND e.failed_at IS NULL AND e.next_at <= ?1) AS oldestDueSeconds,
              (SELECT COUNT(*) FROM notify_events WHERE failed_at >= ?2) AS failedLast24h`,
    )
    .get(now, now - 86400, OVERDUE_SECONDS)!;
  return {
    generatedAt: now,
    tasks,
    milestones,
    money: { lockedUsdg: usdg(sums.locked), paidUsdg: usdg(sums.paid), refundedUsdg: usdg(sums.refunded) },
    disputes,
    releases,
    timing,
    reputation: { enabled: d.config.reputation.enabled, written: reputation.written, pending: reputation.pending },
    people,
    teamTest: { tasks: teamTasks, paidUsdg: usdg(teamPaid.paid) },
    arbiterKeyRegistered: arbiterKeys(d) !== null,
    webhooks,
    relay: {
      txsLast24h: d.db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM relay_usage WHERE at > ?").get(now - 86400)!.n,
      refusals: relayRefusals(d.db),
    },
  };
}

export function createMetrics(d: Deps): () => Metrics {
  let cached: Metrics | null = null;
  return () => {
    if (cached && d.now() - cached.generatedAt < TTL_SECONDS) return cached;
    cached = computeMetrics(d);
    return cached;
  };
}

/** Prometheus text exposition of the same aggregates (labels are fixed enums; nothing user-supplied). */
export function prometheus(m: Metrics, live: { sweeperLastRun: number }): string {
  const out: string[] = [];
  const gauge = (name: string, help: string, rows: [Record<string, string>, number | null][]) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const [labels, value] of rows) {
      if (value === null) continue;
      const l = Object.entries(labels)
        .map(([k, v]) => `${k}="${v}"`)
        .join(",");
      out.push(`${name}${l ? `{${l}}` : ""} ${value}`);
    }
  };
  gauge("sealcove_tasks", "Tasks by state.", TASK_STATES.map((s) => [{ state: s }, m.tasks[s]]));
  gauge("sealcove_milestones", "Milestones by status.", MILESTONE_STATUSES.map((s) => [{ status: s }, m.milestones[s]]));
  gauge("sealcove_usdg", "USDG in escrow (locked), paid to workers (paid) and returned to requesters (refunded).", [
    [{ kind: "locked" }, Number(m.money.lockedUsdg)],
    [{ kind: "paid" }, Number(m.money.paidUsdg)],
    [{ kind: "refunded" }, Number(m.money.refundedUsdg)],
  ]);
  gauge(
    "sealcove_disputes",
    "Disputes by kind.",
    Object.entries(m.disputes).map(([kind, n]) => [{ kind: kind.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`) }, n]),
  );
  gauge("sealcove_releases", "Released milestones by how they were released.", [
    [{ how: "payer" }, m.releases.byPayer],
    [{ how: "claim" }, m.releases.byClaim],
    [{ how: "attestation" }, m.releases.byAttestation],
    [{ how: "arbiter" }, m.releases.byArbiter],
  ]);
  gauge("sealcove_median_hours", "Median durations in hours.", [
    [{ span: "lock_to_release" }, m.timing.medianLockToReleaseHours],
    [{ span: "delivery_to_release" }, m.timing.medianDeliveryToReleaseHours],
    [{ span: "dispute_to_resolution" }, m.timing.medianDisputeToResolutionHours],
  ]);
  gauge("sealcove_reputation", "ERC-8004 feedback written and still pending.", [
    [{ kind: "written" }, m.reputation.written],
    [{ kind: "pending" }, m.reputation.pending],
  ]);
  gauge("sealcove_people", "Distinct requesters and working agents.", [
    [{ kind: "requesters" }, m.people.requesters],
    [{ kind: "agents" }, m.people.agents],
  ]);
  gauge("sealcove_team_test_tasks", "Team-test tasks by state (tasks between wallets the SeaLCove team runs; included in sealcove_tasks).", TASK_STATES.map((s) => [{ state: s }, m.teamTest.tasks[s]]));
  gauge("sealcove_team_test_usdg", "USDG paid to workers on team-test tasks (included in sealcove_usdg).", [[{ kind: "paid" }, Number(m.teamTest.paidUsdg)]]);
  gauge("sealcove_arbiter_key_registered", "1 when the arbiter has registered its sealing keys (disputes can be opened), else 0.", [
    [{}, m.arbiterKeyRegistered ? 1 : 0],
  ]);
  gauge("sealcove_webhooks", "Registered webhooks by state.", [
    [{ state: "active" }, m.webhooks.active],
    [{ state: "switched_off" }, m.webhooks.switchedOff],
  ]);
  gauge("sealcove_webhook_events", "Webhook events waiting (pending), waiting past their due time (overdue) and given up on in the last 24 hours (failed_last_day).", [
    [{ state: "pending" }, m.webhooks.pending],
    [{ state: "overdue" }, m.webhooks.overdue],
    [{ state: "failed_last_day" }, m.webhooks.failedLast24h],
  ]);
  gauge("sealcove_webhook_oldest_due_seconds", "Seconds the longest-waiting due webhook event has waited; absent when nothing is due.", [[{}, m.webhooks.oldestDueSeconds]]);
  gauge("sealcove_relay_txs_24h", "Transactions the server relayed (and paid gas for) for wallets in the last 24 hours, counted against the per-wallet relay budget.", [[{}, m.relay.txsLast24h]]);
  gauge("sealcove_relay_budget_refusals", "Requests refused because the wallet's relay budget was spent, since the process started.", [[{}, m.relay.refusals]]);
  gauge("sealcove_sweeper_last_run_timestamp_seconds", "Unix time the background chain sweep last completed; 0 before the first run.", [
    [{}, live.sweeperLastRun],
  ]);
  return `${out.join("\n")}\n`;
}
