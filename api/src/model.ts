import type { Database } from "bun:sqlite";
import { type Address } from "viem";
import {
  ESCROW_LIMITS,
  Status,
  agreementIdOf,
  boxHash,
  boxTo,
  formatUsdg,
  keyId,
  type BoxKind,
  type Category,
  type Hex,
  type MilestoneStatus,
  type PublicMilestone,
  type PublicTask,
  type Receipt,
  type Role,
  type TaskState,
} from "@sealcove/core";
import type { EscrowChain, ExpectedAgreement } from "./chain.ts";
import type { ServerConfig } from "./config.ts";
import { HttpError, bad, conflict, forbidden, notFound, unprocessable } from "./http.ts";
import type { Limits } from "./limits.ts";
import { isTeamTest } from "./team.ts";
import type { Holders } from "./token.ts";

export interface Deps {
  db: Database;
  chain: EscrowChain;
  config: ServerConfig;
  now: () => number;
  limits: Limits;
  /** Who holds the holder-utility token (see token.ts); everyone is a non-holder while `config.token` is null. */
  holders: Holders;
  /** Throws 503 while the database is over its size guard (`MAX_DB_MB`); gates the routes that add data without moving money. */
  assertRoom: () => void;
  /** Runs best-effort work (reputation feedback) after the response is on its way; never blocks or fails a request. */
  spawn: (work: () => Promise<void>) => void;
  /** Key that seals the webhook signing secrets in the database (see secretbox.ts). */
  webhookKey: Uint8Array;
}

export const MAX_BOX_CHARS = 800 * 1024;
/** Evidence carries the brief, the delivery and the reason in one box, so it may be larger than a brief or a delivery. */
export const MAX_EVIDENCE_BOX_CHARS = 1700 * 1024;

export type StoredBoxKind = BoxKind | "dispute" | "response";

export interface TaskRow {
  id: string;
  state: TaskState;
  category: Category;
  summary: string;
  requester: Address;
  requester_key: Hex;
  requester_key_pq: Hex | null;
  requester_key_sig: Hex | null;
  worker: Address | null;
  worker_key: Hex | null;
  worker_key_pq: Hex | null;
  worker_key_sig: Hex | null;
  worker_agent_id: string | null;
  bounty_atomic: number;
  deadline_hours: number;
  review_window_hours: number;
  auto_release: number;
  attest_secret_hash: string | null;
  deadline_at: number | null;
  commitment: Hex;
  terms_hash: Hex;
  created_at: number;
  updated_at: number;
  approved_at: number | null;
  finalized_at: number | null;
  last_synced_at: number | null;
  request_count: number;
}

export interface MilestoneRow {
  task_id: string;
  idx: number;
  amount_atomic: number;
  status: MilestoneStatus;
  agreement_id: Hex | null;
  salt: Hex | null;
  arbiter: Address | null;
  verifier: Address | null;
  lock_tx: Hex | null;
  deliver_tx: Hex | null;
  dispute_tx: Hex | null;
  claim_tx: Hex | null;
  release_tx: Hex | null;
  refund_tx: Hex | null;
  resolve_tx: Hex | null;
  receipt: string | null;
  receipt_hash: Hex | null;
  deliveries: number;
  locked_at: number | null;
  delivered_at: number | null;
  review_ends_at: number | null;
  disputed_at: number | null;
  released_at: number | null;
  refunded_at: number | null;
  split_at: number | null;
  release_how: 0 | 1 | 2 | 3 | 4 | null;
  paid_atomic: number | null;
  resolution_how: "arbiter" | "timeout" | null;
  reputation_tx: Hex | null;
  reputation_attempts: number;
  reputation_next_at: number | null;
  reputation_error: string | null;
  evidence: number;
}

export interface RequestRow {
  worker: Address;
  worker_key: Hex;
  worker_key_pq: Hex | null;
  worker_key_sig: Hex | null;
  agent_id: string | null;
  pitch: string;
  created_at: number;
}

export interface Loaded {
  row: TaskRow;
  ms: MilestoneRow[];
}

export const TASK_SELECT = `SELECT t.*, (SELECT COUNT(*) FROM requests r WHERE r.task_id = t.id) AS request_count FROM tasks t`;
export const MILESTONE_SELECT = `SELECT m.*, (SELECT COUNT(*) FROM boxes b WHERE b.task_id = m.task_id AND b.milestone = m.idx AND b.kind IN ('dispute','response')) AS evidence FROM milestones m`;

/** The milestone status each on-chain status maps to. */
export const MILESTONE_OF_CHAIN: Readonly<Record<number, MilestoneStatus>> = {
  [Status.Locked]: "locked",
  [Status.Delivered]: "delivered",
  [Status.Disputed]: "disputed",
  [Status.Released]: "released",
  [Status.Refunded]: "refunded",
  [Status.Split]: "split",
};

export const FINAL_MILESTONE_STATUSES: readonly MilestoneStatus[] = ["released", "refunded", "split"];
export const isFinalMilestone = (s: MilestoneStatus): boolean => FINAL_MILESTONE_STATUSES.includes(s);

// ---------------------------------------------------------------- reads & serialization

export function loadTask(db: Database, id: string): Loaded {
  if (!/^[0-9a-f]{16}$/.test(id)) throw notFound("task not found");
  const row = db.query<TaskRow, [string]>(`${TASK_SELECT} WHERE t.id = ?`).get(id);
  if (!row) throw notFound("task not found");
  const ms = db.query<MilestoneRow, [string]>(`${MILESTONE_SELECT} WHERE m.task_id = ? ORDER BY m.idx`).all(id);
  return { row, ms };
}

export function serializeMilestone(m: MilestoneRow): PublicMilestone {
  const paid = m.paid_atomic;
  const final = isFinalMilestone(m.status);
  return {
    index: m.idx,
    amountUsdg: formatUsdg(BigInt(m.amount_atomic)),
    status: m.status,
    agreementId: m.agreement_id,
    salt: m.salt,
    lockTx: m.lock_tx,
    releaseTx: m.release_tx,
    refundTx: m.refund_tx,
    deliveredTx: m.deliver_tx,
    disputeTx: m.dispute_tx,
    claimTx: m.claim_tx,
    resolveTx: m.resolve_tx,
    receipt: m.receipt ? (JSON.parse(m.receipt) as Receipt) : null,
    deliveries: m.deliveries,
    reviewEndsAt: m.review_ends_at,
    dispute:
      m.disputed_at === null
        ? null
        : { openedAt: m.disputed_at, expiresAt: m.disputed_at + ESCROW_LIMITS.arbiterTimeoutSeconds, evidence: m.evidence },
    resolution:
      final && paid !== null && m.resolution_how
        ? {
            toPayeeUsdg: formatUsdg(BigInt(paid)),
            toPayerUsdg: formatUsdg(BigInt(m.amount_atomic - paid)),
            tx: m.resolve_tx ?? m.refund_tx ?? m.release_tx ?? "0x",
            how: m.resolution_how,
          }
        : null,
    releaseHow: m.release_how,
    reputationTx: m.reputation_tx,
  };
}

export function serializeTask(row: TaskRow, ms: MilestoneRow[], teamWallets: readonly Address[]): PublicTask {
  return {
    id: row.id,
    state: row.state,
    category: row.category,
    summary: row.summary,
    requester: row.requester,
    requesterKey: row.requester_key,
    requesterKeyPq: row.requester_key_pq,
    requesterKeySig: row.requester_key_sig,
    worker: row.worker,
    workerKey: row.worker_key,
    workerKeyPq: row.worker_key_pq,
    workerKeySig: row.worker_key_sig,
    workerAgentId: row.worker_agent_id,
    bountyUsdg: formatUsdg(BigInt(row.bounty_atomic)),
    deadlineHours: row.deadline_hours,
    reviewWindowHours: row.review_window_hours,
    autoRelease: row.auto_release === 1,
    deadlineAt: row.deadline_at,
    commitment: row.commitment,
    termsHash: row.terms_hash,
    milestones: ms.map(serializeMilestone),
    requests: row.request_count,
    teamTest: isTeamTest(teamWallets, row.requester, row.worker),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function taskJson(d: Deps, id: string): PublicTask {
  const t = loadTask(d.db, id);
  return serializeTask(t.row, t.ms, d.config.teamTestWallets);
}

export function roleOf(d: Deps, t: TaskRow, me: Address | null): Role {
  if (!me) return "viewer";
  if (t.requester === me) return "requester";
  if (t.worker === me) return "worker";
  const req = d.db.query("SELECT 1 FROM requests WHERE task_id = ? AND worker = ?").get(t.id, me);
  return req ? "applicant" : "viewer";
}

// ---------------------------------------------------------------- helpers for writes

export function need(me: Address | null): Address {
  if (!me) throw new HttpError(401, "sign in first");
  return me;
}

export function requesterOnly(t: Loaded, me: Address): void {
  if (t.row.requester !== me) throw forbidden("only the requester can do this");
}

export function workerOnly(t: Loaded, me: Address): void {
  if (t.row.worker !== me) throw forbidden("only the assigned worker can do this");
}

/** A sealing recipient as the API knows it: the X25519 key and, when published, the X-Wing key. */
export interface BoxRecipient {
  key: Hex;
  keyPq: Hex | null;
}

export interface CheckedBox {
  box: string;
  hash: Hex;
  to: Hex;
}

/**
 * A box must be sealed to the recipient's post-quantum key when it published one (a v2 box), otherwise to its X25519 key
 * (a v1 box): the recipient's strongest published key is the only one a server-visible ciphertext may rely on.
 */
export function sealedTo(v: unknown, field: string, recipient: BoxRecipient, who: string, maxChars: number = MAX_BOX_CHARS): CheckedBox {
  if (typeof v !== "string" || v.length === 0) throw bad(`${field} must be a sealed box string`);
  if (v.length > maxChars) throw bad(`${field} is larger than ${Math.round(maxChars / 1024)} KB`);
  let to: Hex;
  try {
    to = boxTo(v);
  } catch {
    throw bad(`${field} is not a SeaLCove box`);
  }
  const want = keyId(recipient.keyPq ?? recipient.key);
  if (to.toLowerCase() !== want.toLowerCase()) {
    throw bad(
      recipient.keyPq
        ? `${field} must be a v2 box sealed to the ${who}'s post-quantum key`
        : `${field} must be sealed to the ${who}'s key`,
    );
  }
  return { box: v, hash: boxHash(v), to: to.toLowerCase() as Hex };
}

export function insertBox(d: Deps, taskId: string, kind: StoredBoxKind, b: CheckedBox, author: Address, milestone: number | null): void {
  const exists = d.db.query("SELECT 1 FROM boxes WHERE hash = ?").get(b.hash);
  if (exists) throw conflict("this exact box was already uploaded");
  d.db
    .query("INSERT INTO boxes (hash, task_id, kind, to_key_id, milestone, author, box, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(b.hash, taskId, kind, b.to, milestone, author, b.box, d.now());
}

/** Compare-and-set a task's state; throws 409 when someone else moved it first. */
export function casState(d: Deps, id: string, from: TaskState, to: TaskState, extra = ""): void {
  const r = d.db.query(`UPDATE tasks SET state = ?, updated_at = ?${extra} WHERE id = ? AND state = ?`).run(to, d.now(), id, from);
  if (r.changes !== 1) throw conflict(`task is no longer ${from}`);
}

export function touch(d: Deps, id: string): void {
  d.db.query("UPDATE tasks SET updated_at = ? WHERE id = ?").run(d.now(), id);
}

export function milestoneOf(t: Loaded, i: string): MilestoneRow {
  const idx = Number(i);
  const m = Number.isInteger(idx) ? t.ms[idx] : undefined;
  if (!m) throw notFound("milestone not found");
  return m;
}

/**
 * Moves the task forward when milestone statuses allow it (locking → working → paid/refunded/closed).
 * CAS without throwing: a concurrent request that already advanced the task is not an error here.
 */
export function recompute(d: Deps, id: string): void {
  d.db.transaction(() => {
    const t = loadTask(d.db, id);
    const statuses = t.ms.map((m) => m.status);
    const advance = d.db.query("UPDATE tasks SET state = ?, updated_at = ?, finalized_at = ? WHERE id = ? AND state = ?");
    const now = d.now();
    let state = t.row.state;
    if (state === "locking" && statuses.every((s) => s !== "pending")) {
      if (advance.run("working", now, null, id, "locking").changes === 1) state = "working";
    }
    if (state === "working" && statuses.every(isFinalMilestone)) {
      const next: TaskState = statuses.every((s) => s === "released")
        ? "paid"
        : statuses.every((s) => s === "refunded")
          ? "refunded"
          : "closed";
      advance.run(next, now, now, id, "working");
    }
  })();
}

/** The agreement the server fixed for a milestone at approval: every field the escrow snapshots. */
export function expectedAgreement(t: Loaded, m: MilestoneRow): ExpectedAgreement {
  if (!m.agreement_id || !t.row.worker || t.row.deadline_at === null || !m.arbiter || m.verifier === null) {
    throw conflict("milestone has no agreement yet");
  }
  return {
    id: m.agreement_id,
    payer: t.row.requester,
    payee: t.row.worker,
    amount: BigInt(m.amount_atomic),
    deadline: BigInt(t.row.deadline_at),
    termsHash: t.row.terms_hash,
    reviewWindow: t.row.review_window_hours * 3600,
    arbiter: m.arbiter,
    verifier: m.verifier,
  };
}

/** The agreement id of a milestone's fixed parameters (what approval stores and the 402 offer repeats). */
export function agreementIdFor(d: Deps, e: Omit<ExpectedAgreement, "id">, salt: Hex): Hex {
  return agreementIdOf(d.config.escrow, d.config.chainId, {
    payer: e.payer,
    payee: e.payee,
    amount: e.amount,
    deadline: e.deadline,
    termsHash: e.termsHash,
    salt,
    reviewWindow: e.reviewWindow,
    arbiter: e.arbiter,
    verifier: e.verifier,
  });
}

/**
 * The time the escrow will see on the next transaction: the later of the server clock and the latest block
 * (a dev chain may run ahead of the clock after a time warp, an idle one behind it).
 */
export async function chainNow(d: Deps): Promise<number> {
  return Math.max(d.now(), await d.chain.blockTime());
}

/** A relayed signature needs more than this many seconds of validity left, so it is still good when the transaction lands. */
export const RELAY_MIN_VALIDITY_SECONDS = 120;
/** Longer validity is refused: a leaked signature would stay usable for as long. */
export const RELAY_MAX_VALIDITY_SECONDS = 7 * 86_400;

/**
 * The `validBefore` (unix seconds, decimal string) a client signed a relayed message with. The server rebuilds the typed
 * data with exactly this value, so it must be an integer the escrow can still accept when the transaction lands.
 * `now` is the chain's clock (`chainNow`), the one the escrow compares against.
 */
export function validBeforeOf(v: unknown, now: number): bigint {
  if (typeof v !== "string" || !/^(0|[1-9]\d{0,19})$/.test(v)) throw unprocessable("validBefore must be a decimal string of unix seconds");
  const validBefore = BigInt(v);
  if (validBefore <= BigInt(now + RELAY_MIN_VALIDITY_SECONDS)) {
    throw unprocessable(`validBefore is expired or too close to expiring: it must be more than ${RELAY_MIN_VALIDITY_SECONDS} s from now`);
  }
  if (validBefore > BigInt(now + RELAY_MAX_VALIDITY_SECONDS)) {
    throw unprocessable(`validBefore must be at most ${RELAY_MAX_VALIDITY_SECONDS / 86_400} days from now`);
  }
  return validBefore;
}

/** Who holds the lock on a milestone: a user action (competitors get 409) or a background chain sync (competitors wait). */
const busy = new Map<string, { background: boolean; done: Promise<void> }>();

async function acquire(key: string, background: boolean): Promise<(() => void) | null> {
  for (;;) {
    const holder = busy.get(key);
    if (!holder) break;
    // A user action never fails because a background sync happens to be reading the same milestone: it waits for it.
    if (!holder.background || background) return null;
    await holder.done;
  }
  let release!: () => void;
  const done = new Promise<void>((resolve) => (release = resolve));
  busy.set(key, { background, done });
  return () => {
    busy.delete(key);
    release();
  };
}

/** One chain-writing action per milestone at a time: a second concurrent one gets 409 instead of racing the first. */
export async function exclusive<T>(taskId: string, idx: number, fn: () => Promise<T>): Promise<T> {
  const release = await acquire(`${taskId}:${idx}`, false);
  if (!release) throw conflict("another action on this milestone is in progress");
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Holds every milestone of a task (in index order, so two callers cannot deadlock); 409 when any is mid-action. */
export async function exclusiveTask<T>(taskId: string, milestones: number, fn: () => Promise<T>): Promise<T> {
  const held: (() => void)[] = [];
  try {
    for (let idx = 0; idx < milestones; idx++) {
      const release = await acquire(`${taskId}:${idx}`, false);
      if (!release) throw conflict("another action on this task is in progress");
      held.push(release);
    }
    return await fn();
  } finally {
    for (const release of held) release();
  }
}

/** Runs `fn` as background work on a milestone, or returns `skipped` when something else holds it (that holder reconciles itself). */
export async function background<T, S>(taskId: string, idx: number, fn: () => Promise<T>, skipped: S): Promise<T | S> {
  const release = await acquire(`${taskId}:${idx}`, true);
  if (!release) return skipped;
  try {
    return await fn();
  } finally {
    release();
  }
}
