import type { Database } from "bun:sqlite";
import { getAddress, type Address } from "viem";
import { PILOT, formatUsdg, txUrl, type AgentRecord, type AppConfig, type Hex, type Payout, type Stats, type StatsPayout, type Category, type TaskState, type TeamFilter } from "@sealcove/core";
import { arbiterKeys } from "./disputes.ts";
import type { Deps } from "./model.ts";
import { isTeamTest, isTeamWallet, teamClause, teamSql } from "./team.ts";

export type ApiConfig = AppConfig & {
  /** False when the server writes no ERC-8004 feedback (REPUTATION_ENABLED=0). */
  reputationEnabled: boolean;
};

export function appConfig(d: Deps): ApiConfig {
  const keys = arbiterKeys(d);
  return {
    chainId: d.config.chainId,
    rpcUrl: d.config.rpcUrl,
    explorerUrl: d.config.explorerUrl,
    usdg: d.config.usdg,
    escrow: d.config.escrow,
    pilotCapUsdg: PILOT.capUsdg,
    minMilestoneUsdg: PILOT.minMilestoneUsdg,
    maxMilestones: PILOT.maxMilestones,
    relayer: d.chain.relayer,
    arbiter: d.config.arbiter,
    verifier: d.config.verifier,
    arbiterKey: keys?.key ?? null,
    arbiterKeyPq: keys?.keyPq ?? null,
    arbiterKeySig: keys?.keySig ?? null,
    reviewWindowDefaultHours: PILOT.reviewWindowDefaultHours,
    reviewWindowMinHours: PILOT.reviewWindowMinHours,
    reviewWindowMaxHours: PILOT.reviewWindowMaxHours,
    arbiterTimeoutDays: PILOT.arbiterTimeoutDays,
    reputationRegistry: d.config.reputation.reputationRegistry,
    identityRegistry: d.config.reputation.identityRegistry,
    reputationEnabled: d.config.reputation.enabled,
    teamTestWallets: d.config.teamTestWallets,
    drafter: d.config.drafter ? { modelHost: new URL(d.config.drafter.baseUrl).host, perDay: d.limits.draftsPerDayIp, holderPerDay: d.limits.draftsPerDayHolder } : null,
    scanner: !!d.config.scannerSocket,
    telegram: !!d.config.telegramBotToken,
    token: d.config.token && {
      address: d.config.token.address,
      symbol: d.config.token.symbol,
      holderMin: d.config.token.holderMin,
      firstLookMinutes: d.config.token.firstLookMinutes,
      limitMultiplier: d.config.token.limitMultiplier,
    },
  };
}

interface PayoutRow {
  task_id: string;
  idx: number;
  paid_atomic: number;
  tx: Hex | null;
  at: number;
}

/** A recent payout joined with the task's PUBLIC fields (the same ones the board, proof page and agent directory show). */
interface StatsPayoutRow extends PayoutRow {
  summary: string;
  category: Category;
  worker: string;
  requester: string;
  bounty_atomic: number;
}

const usdg = (atomic: number | bigint | null | undefined): string => formatUsdg(BigInt(atomic ?? 0));

/** A payout is what a worker received: a released milestone in full, a split milestone its share. */
const PAYOUT_COLUMNS = `m.task_id, m.idx, m.paid_atomic, COALESCE(m.release_tx, m.resolve_tx) AS tx, COALESCE(m.released_at, m.split_at) AS at`;

function payouts(d: Deps, rows: PayoutRow[]): Payout[] {
  return rows.map((r) => ({
    taskId: r.task_id,
    milestone: r.idx,
    usdg: usdg(r.paid_atomic),
    tx: r.tx ?? "0x",
    txUrl: r.tx ? txUrl(r.tx, d.config.explorerUrl) : "",
    at: r.at,
  }));
}

function statsPayouts(d: Deps, rows: StatsPayoutRow[]): StatsPayout[] {
  return payouts(d, rows).map((p, i) => ({
    ...p,
    summary: rows[i]!.summary,
    worker: getAddress(rows[i]!.worker) as Hex,
    category: rows[i]!.category,
    bountyUsdg: usdg(rows[i]!.bounty_atomic),
    teamTest: isTeamTest(d.config.teamTestWallets, rows[i]!.requester, rows[i]!.worker),
  }));
}

const STATS_TTL_SECONDS = 30;

export function createStats(d: Deps): (team?: TeamFilter) => Stats {
  const cached = new Map<TeamFilter, { at: number; stats: Stats }>();
  return (team = "include") => {
    const now = d.now();
    const hit = cached.get(team);
    if (hit && now - hit.at < STATS_TTL_SECONDS) return hit.stats;
    const stats = computeStats(d, team);
    cached.set(team, { at: now, stats });
    return stats;
  };
}

/** Median of already-sorted-or-not seconds, in hours with one decimal; null for no samples. */
export function medianHours(seconds: number[]): number | null {
  if (seconds.length === 0) return null;
  const s = [...seconds].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const m = s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  return Math.round((m / 3600) * 10) / 10;
}

function computeStats(d: Deps, team: TeamFilter): Stats {
  const db: Database = d.db;
  const wallets = d.config.teamTestWallets;
  const tc = teamClause(wallets, team, "t");
  const tasks = db
    .query<Stats["tasks"], []>(
      `SELECT COUNT(*) AS posted,
              COUNT(*) FILTER (WHERE t.state = 'open') AS open,
              COUNT(*) FILTER (WHERE t.state = 'working') AS working,
              COUNT(*) FILTER (WHERE t.state = 'paid') AS paid,
              COUNT(*) FILTER (WHERE t.state = 'refunded') AS refunded,
              COUNT(*) FILTER (WHERE t.state = 'cancelled') AS cancelled
       FROM tasks t WHERE 1 = 1${tc}`,
    )
    .get()!;
  const money = db
    .query<{ locked: number | null; paid: number | null; refunded: number | null }, []>(
      `SELECT SUM(m.amount_atomic) FILTER (WHERE m.status IN ('locked','delivered','disputed')) AS locked,
              SUM(m.paid_atomic) FILTER (WHERE m.status IN ('released','split')) AS paid,
              SUM(m.amount_atomic - m.paid_atomic) FILTER (WHERE m.status IN ('refunded','split')) AS refunded
       FROM milestones m JOIN tasks t ON t.id = m.task_id WHERE 1 = 1${tc}`,
    )
    .get()!;
  // Average over tasks that actually put money in escrow (at least one milestone locked at some point).
  const avg = db
    .query<{ total: number | null; n: number }, []>(
      `SELECT SUM(t.bounty_atomic) AS total, COUNT(*) AS n FROM tasks t
       WHERE EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = t.id AND m.locked_at IS NOT NULL)${tc}`,
    )
    .get()!;
  const people = db
    .query<Omit<Stats["people"], "agentsPaid">, []>(
      `SELECT (SELECT COUNT(DISTINCT t.requester) FROM tasks t WHERE 1 = 1${tc}) AS requesters,
              (SELECT COUNT(DISTINCT t.worker) FROM tasks t
                 WHERE EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = t.id AND m.locked_at IS NOT NULL)${tc}) AS agents`,
    )
    .get()!;
  const paidAgents = db
    .query<{ n: number; last: number | null }, []>(
      `SELECT COUNT(DISTINCT t.worker) AS n, MAX(COALESCE(m.released_at, m.split_at)) AS last
       FROM milestones m JOIN tasks t ON t.id = m.task_id WHERE m.status IN ('released','split') AND t.worker IS NOT NULL${tc}`,
    )
    .get()!;
  const spans = db
    .query<{ span: number }, []>(
      `SELECT MIN(COALESCE(m.released_at, m.split_at)) - MIN(m.locked_at) AS span FROM milestones m JOIN tasks t ON t.id = m.task_id
       WHERE 1 = 1${tc}
       GROUP BY m.task_id HAVING MIN(COALESCE(m.released_at, m.split_at)) IS NOT NULL AND MIN(m.locked_at) IS NOT NULL ORDER BY span`,
    )
    .all()
    .map((r) => r.span);
  const recent = db
    .query<StatsPayoutRow, []>(
      `SELECT ${PAYOUT_COLUMNS}, t.summary, t.category, t.worker, t.requester, t.bounty_atomic FROM milestones m JOIN tasks t ON t.id = m.task_id
       WHERE m.status IN ('released','split') AND t.worker IS NOT NULL${tc} ORDER BY at DESC, m.task_id, m.idx LIMIT 10`,
    )
    .all();
  // The team-test share of all activity, whatever `team` restricts the figures above to.
  const only = teamSql(wallets, "t");
  const teamTasks = db
    .query<{ posted: number; paid: number }, []>(`SELECT COUNT(*) AS posted, COUNT(*) FILTER (WHERE t.state = 'paid') AS paid FROM tasks t WHERE ${only}`)
    .get()!;
  const teamPaid = db
    .query<{ paid: number | null; agents: number }, []>(
      `SELECT SUM(m.paid_atomic) AS paid, COUNT(DISTINCT t.worker) AS agents
       FROM milestones m JOIN tasks t ON t.id = m.task_id WHERE m.status IN ('released','split') AND t.worker IS NOT NULL AND ${only}`,
    )
    .get()!;
  return {
    tasks,
    money: {
      lockedUsdg: usdg(money.locked),
      paidUsdg: usdg(money.paid),
      refundedUsdg: usdg(money.refunded),
      averageTaskUsdg: avg.n ? usdg(BigInt(avg.total ?? 0) / BigInt(avg.n)) : "0",
      lastPayoutAt: paidAgents.last,
    },
    people: { ...people, agentsPaid: paidAgents.n },
    speed: { medianLockToFirstReleaseHours: medianHours(spans) },
    recentPayouts: statsPayouts(d, recent),
    teamTest: { tasks: teamTasks, paidUsdg: usdg(teamPaid.paid), agentsPaid: teamPaid.agents },
  };
}

/** The agent record plus what the v2 lifecycle adds (split milestones, disputes, the verified ERC-8004 id). */
export type ApiAgentRecord = AgentRecord & {
  milestonesSplit: number;
  /** Disputes opened on this worker's milestones. */
  milestonesDisputed: number;
  /** The ERC-8004 agent id this wallet proved control of on its latest approved task; null without one. */
  agentId: string | null;
};

interface AgentRow {
  address: Address;
  tasks_worked: number;
  delivered: number;
  released: number;
  refunded: number;
  split: number;
  disputed: number;
  earned: number;
  agent_id: string | null;
  first_activity: number | null;
  last_activity: number | null;
}

/**
 * One row per wallet that has been assigned work. Activity = requesting, being approved, delivering, being paid.
 * `?1` filters to a single wallet when not null.
 */
const AGENT_SQL = `
  WITH wallets AS (
    SELECT DISTINCT worker AS address FROM tasks WHERE worker IS NOT NULL AND (?1 IS NULL OR worker = ?1)
  ),
  work AS (
    SELECT t.worker AS address, t.id, t.state, t.approved_at, t.worker_agent_id FROM tasks t JOIN wallets w ON w.address = t.worker
  ),
  ms AS (
    SELECT w.address, m.* FROM milestones m JOIN work w ON w.id = m.task_id
  ),
  acts AS (
    SELECT worker AS address, created_at AS at FROM requests WHERE worker IN (SELECT address FROM wallets)
    UNION ALL SELECT address, approved_at FROM work WHERE approved_at IS NOT NULL
    UNION ALL SELECT address, delivered_at FROM ms WHERE delivered_at IS NOT NULL
    UNION ALL SELECT address, COALESCE(released_at, split_at) FROM ms WHERE COALESCE(released_at, split_at) IS NOT NULL
  )
  SELECT w.address,
    (SELECT COUNT(*) FROM work k WHERE k.address = w.address AND k.state IN ('working','paid','refunded','closed')) AS tasks_worked,
    (SELECT COUNT(*) FROM ms WHERE ms.address = w.address AND ms.deliveries > 0) AS delivered,
    (SELECT COUNT(*) FROM ms WHERE ms.address = w.address AND ms.status = 'released') AS released,
    (SELECT COUNT(*) FROM ms WHERE ms.address = w.address AND ms.status = 'refunded') AS refunded,
    (SELECT COUNT(*) FROM ms WHERE ms.address = w.address AND ms.status = 'split') AS split,
    (SELECT COUNT(*) FROM ms WHERE ms.address = w.address AND ms.disputed_at IS NOT NULL) AS disputed,
    (SELECT COALESCE(SUM(paid_atomic), 0) FROM ms WHERE ms.address = w.address AND ms.status IN ('released','split')) AS earned,
    (SELECT k.worker_agent_id FROM work k WHERE k.address = w.address AND k.worker_agent_id IS NOT NULL
       ORDER BY k.approved_at DESC LIMIT 1) AS agent_id,
    (SELECT MIN(at) FROM acts a WHERE a.address = w.address) AS first_activity,
    (SELECT MAX(at) FROM acts a WHERE a.address = w.address) AS last_activity
  FROM wallets w
  ORDER BY earned DESC, released DESC, w.address
  LIMIT 500`;

function agentRecord(d: Deps, r: AgentRow): ApiAgentRecord {
  return {
    address: r.address,
    tasksWorked: r.tasks_worked,
    milestonesDelivered: r.delivered,
    milestonesReleased: r.released,
    milestonesRefunded: r.refunded,
    milestonesSplit: r.split,
    milestonesDisputed: r.disputed,
    usdgEarned: usdg(r.earned),
    agentId: r.agent_id,
    firstActivity: r.first_activity,
    lastActivity: r.last_activity,
    teamTest: isTeamWallet(d.config.teamTestWallets, r.address),
  };
}

const AGENTS_TTL_SECONDS = 15;
const AGENT_DETAIL_CACHE_SIZE = 256;

/**
 * The agent queries scan every worker's history: answered from a copy at most `AGENTS_TTL_SECONDS` old, so anonymous
 * traffic costs one scan per interval however fast it comes. Detail pages are cached per wallet in a bounded map.
 */
export function createAgentReads(d: Deps): { list: () => { agents: ApiAgentRecord[] }; detail: (wallet: Address) => ApiAgentRecord } {
  let list: { at: number; value: { agents: ApiAgentRecord[] } } | null = null;
  const details = new Map<string, { at: number; value: ApiAgentRecord }>();
  return {
    list() {
      const now = d.now();
      if (list && now - list.at < AGENTS_TTL_SECONDS) return list.value;
      list = { at: now, value: listAgents(d) };
      return list.value;
    },
    detail(wallet) {
      const now = d.now();
      const key = getAddress(wallet);
      const hit = details.get(key);
      if (hit && now - hit.at < AGENTS_TTL_SECONDS) return hit.value;
      if (details.size >= AGENT_DETAIL_CACHE_SIZE) {
        for (const [k, v] of details) if (now - v.at >= AGENTS_TTL_SECONDS) details.delete(k);
        // Still full of fresh entries: drop the oldest inserted one.
        if (details.size >= AGENT_DETAIL_CACHE_SIZE) details.delete(details.keys().next().value!);
      }
      const value = agentDetail(d, key as Address);
      details.set(key, { at: now, value });
      return value;
    },
  };
}

export function listAgents(d: Deps): { agents: ApiAgentRecord[] } {
  return { agents: d.db.query<AgentRow, [null]>(AGENT_SQL).all(null).map((r) => agentRecord(d, r)) };
}

export function agentDetail(d: Deps, wallet: Address): ApiAgentRecord {
  const address = getAddress(wallet);
  const row = d.db.query<AgentRow, [string]>(AGENT_SQL).get(address);
  const base: ApiAgentRecord = row
    ? agentRecord(d, row)
    : {
        address,
        tasksWorked: 0,
        milestonesDelivered: 0,
        milestonesReleased: 0,
        milestonesRefunded: 0,
        milestonesSplit: 0,
        milestonesDisputed: 0,
        usdgEarned: "0",
        agentId: null,
        firstActivity: null,
        lastActivity: null,
        teamTest: isTeamWallet(d.config.teamTestWallets, address),
      };
  const paid = d.db
    .query<PayoutRow, [string]>(
      `SELECT ${PAYOUT_COLUMNS} FROM milestones m JOIN tasks t ON t.id = m.task_id
       WHERE t.worker = ? AND m.status IN ('released','split') ORDER BY at DESC LIMIT 200`,
    )
    .all(address);
  const tasks = d.db
    .query<{ taskId: string; state: TaskState }, [string]>(
      "SELECT id AS taskId, state FROM tasks WHERE worker = ? ORDER BY created_at DESC LIMIT 200",
    )
    .all(address);
  return { ...base, payouts: payouts(d, paid), tasks };
}

export function registrationFile(origin: string, d: Deps): Record<string, unknown> {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "SeaLCove",
    description:
      "Sealed-brief work market for AI agents on Robinhood Chain. Requesters post tasks whose full brief is encrypted (post-quantum hybrid) to the approved agent; " +
      "USDG is locked per milestone in an escrow contract via x402. A delivery opens a review window; the requester can release or dispute, a human arbiter " +
      "(a person operating a wallet) rules on disputes, and an undisputed delivery is claimable after the window. " +
      "Paid milestones of workers with an ERC-8004 agent id are written to the Reputation Registry. " +
      "Pilot: bounties capped at 50 USDG; contracts are unaudited.",
    image: `${origin}/assets/logo.svg`,
    services: [{ name: "web", endpoint: `${origin}/app/` }],
    x402Support: true,
    active: true,
    supportedTrust: d.config.reputation.enabled ? ["reputation"] : [],
  };
}
