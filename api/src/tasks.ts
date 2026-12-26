import { getAddress, isAddressEqual, type Address } from "viem";
import {
  CATEGORIES,
  LEGACY_PAYMENT_HEADER,
  NETWORK,
  LOCK_SCHEME,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  PILOT,
  Status,
  X402_VERSION,
  ZERO_ADDRESS,
  decodePaymentHeader,
  deliverTypedData,
  encodePaymentRequired,
  encodePaymentResponse,
  isAgentId,
  parseUsdg,
  randomHex,
  receiptHashOf,
  receiveAuthorizationTypedData,
  releaseTypedData,
  sha256Hex,
  termsHashOf,
  type Hex,
  type DecodedPayment,
  type PaymentRequired,
  type PaymentRequirements,
  type PublicTask,
  type Receipt,
  type TaskBox,
  type TaskDetail,
  type TaskRequest,
  type VerifierKind,
} from "@sealcove/core";
import { ChainCheckError, agreementMismatch, type ExpectedAgreement } from "./chain.ts";
import {
  HttpError,
  address,
  bad,
  bool,
  conflict,
  forbidden,
  hex,
  int,
  json,
  notFound,
  oneOf,
  signature as signatureOf,
  str,
  unprocessable,
  usdgAtomic,
} from "./http.ts";
import {
  MILESTONE_SELECT,
  TASK_SELECT,
  agreementIdFor,
  casState,
  chainNow,
  exclusive,
  exclusiveTask,
  expectedAgreement,
  insertBox,
  loadTask,
  milestoneOf,
  need,
  recompute,
  requesterOnly,
  roleOf,
  sealedTo,
  serializeTask,
  taskJson,
  touch,
  validBeforeOf,
  workerOnly,
  type Deps,
  type Loaded,
  type MilestoneRow,
  type RequestRow,
  type TaskRow,
} from "./model.ts";
import { keyBindingFrom } from "./keysig.ts";
import { teamClause, teamParam } from "./team.ts";
import { reconcileMilestone, relay } from "./sync.ts";
import { withRelayBudget } from "./relay-budget.ts";
import { hiddenByFirstLook } from "./token.ts";

const MAX_REQUESTS_PER_TASK = 100;
const DEFAULT_PAGE = 100;
const MAX_PAGE = 200;
const DAY_SECONDS = 86_400;
/** A payment header (base64 JSON of one authorization) is a few hundred bytes. */
const MAX_PAYMENT_HEADER_CHARS = 8 * 1024;
const VERIFIER_KINDS: readonly VerifierKind[] = ["manual", "url", "test", "ci"];
/** Slack on top of the 600 s authorization window for client/server clock drift. */
const VALID_BEFORE_SLACK = 60;
/** A lock authorization must leave at least this long to get mined. */
const VALID_BEFORE_MIN_REMAINING = 15;
/** X-Wing public key length in bytes (ML-KEM-768 + X25519). */
const PQ_KEY_BYTES = 1216;

interface BoxRow {
  kind: TaskBox["kind"];
  hash: Hex;
  to_key_id: Hex;
  box: string;
  milestone: number | null;
  author: Address;
}

// ---------------------------------------------------------------- reads

/** `created_at.id` of the last task of a page: the listing is ordered by newest first, then id. */
const CURSOR = /^(\d{1,12})\.([0-9a-f]{16})$/;

export async function listTasks(d: Deps, me: Address | null, url: URL): Promise<{ tasks: PublicTask[]; nextCursor: string | null }> {
  const view = oneOf(url.searchParams.get("view") ?? "open", "view", ["open", "mine", "work"] as const);
  const categoryParam = url.searchParams.get("category");
  const category = categoryParam ? oneOf(categoryParam, "category", CATEGORIES) : null;
  if (view !== "open" && !me) throw new HttpError(401, "sign in to see your tasks");
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (view === "open") {
    where.push("t.state = 'open'");
    // First look: until FIRST_LOOK_MINUTES have passed an open task is listed to holders (and to its requester) only.
    const token = d.config.token;
    if (token && token.firstLookMinutes > 0 && !(await d.holders.isHolder(me))) {
      where.push("(t.created_at <= ? OR t.requester = ?)");
      args.push(d.now() - token.firstLookMinutes * 60, me ?? "");
    }
  } else if (view === "mine") {
    where.push("t.requester = ?");
    args.push(me!);
  } else {
    where.push("(t.worker = ? OR EXISTS (SELECT 1 FROM requests r WHERE r.task_id = t.id AND r.worker = ?))");
    args.push(me!, me!);
  }
  if (category) {
    where.push("t.category = ?");
    args.push(category);
  }
  const team = teamParam(url);
  if (team !== "include") where.push(teamClause(d.config.teamTestWallets, team).slice(" AND ".length));
  const limitParam = url.searchParams.get("limit");
  let limit = DEFAULT_PAGE;
  if (limitParam !== null) {
    limit = Number(limitParam);
    if (!/^\d+$/.test(limitParam) || limit < 1 || limit > MAX_PAGE) throw bad(`limit must be an integer 1–${MAX_PAGE}`);
  }
  const cursorParam = url.searchParams.get("cursor");
  if (cursorParam !== null) {
    const c = CURSOR.exec(cursorParam);
    if (!c) throw bad("cursor is not one this server issued");
    where.push("(t.created_at < ? OR (t.created_at = ? AND t.id > ?))");
    args.push(Number(c[1]), Number(c[1]), c[2]!);
  }
  const fetched = d.db
    .query<TaskRow, (string | number)[]>(`${TASK_SELECT} WHERE ${where.join(" AND ")} ORDER BY t.created_at DESC, t.id LIMIT ${limit + 1}`)
    .all(...args);
  const rows = fetched.slice(0, limit);
  const last = rows.at(-1);
  const nextCursor = fetched.length > limit && last ? `${last.created_at}.${last.id}` : null;
  if (rows.length === 0) return { tasks: [], nextCursor: null };
  const byTask = new Map<string, MilestoneRow[]>();
  const ms = d.db
    .query<MilestoneRow, string[]>(`${MILESTONE_SELECT} WHERE m.task_id IN (${rows.map(() => "?").join(",")}) ORDER BY m.task_id, m.idx`)
    .all(...rows.map((r) => r.id));
  for (const m of ms) {
    const list = byTask.get(m.task_id);
    if (list) list.push(m);
    else byTask.set(m.task_id, [m]);
  }
  return { tasks: rows.map((r) => serializeTask(r, byTask.get(r.id) ?? [], d.config.teamTestWallets)), nextCursor };
}

export async function taskDetail(d: Deps, me: Address | null, id: string): Promise<TaskDetail> {
  const t = loadTask(d.db, id);
  if (await hiddenByFirstLook(d, me, t.row)) throw notFound("task not found");
  const role = roleOf(d, t.row, me);
  let boxes: BoxRow[] = [];
  const boxSql = "SELECT kind, hash, to_key_id, box, milestone, author FROM boxes WHERE task_id = ?";
  if (role === "requester") {
    boxes = d.db
      .query<BoxRow, [string]>(`${boxSql} AND kind IN ('brief-requester','delivery') ORDER BY created_at, rowid`)
      .all(id);
  } else if (role === "worker") {
    boxes = d.db
      .query<BoxRow, [string, string]>(
        `${boxSql} AND (kind = 'brief-worker' OR (kind = 'delivery' AND author = ?)) ORDER BY created_at, rowid`,
      )
      .all(id, me!);
  }
  let requests: RequestRow[] = [];
  const reqSql = "SELECT worker, worker_key, worker_key_pq, worker_key_sig, agent_id, pitch, created_at FROM requests WHERE task_id = ?";
  if (role === "requester") requests = d.db.query<RequestRow, [string]>(`${reqSql} ORDER BY created_at, worker`).all(id);
  else if (role === "worker" || role === "applicant") {
    requests = d.db.query<RequestRow, [string, string]>(`${reqSql} AND worker = ?`).all(id, me!);
  }
  const revisions =
    role === "requester" || role === "worker"
      ? d.db
          .query<{ idx: number; delivery: number; hash: Hex; box: string; created_at: number }, [string]>(
            "SELECT idx, delivery, hash, box, created_at FROM revisions WHERE task_id = ? ORDER BY idx, delivery",
          )
          .all(id)
      : [];
  return {
    task: serializeTask(t.row, t.ms, d.config.teamTestWallets),
    role,
    boxes: boxes.map(
      (b): TaskBox => ({ kind: b.kind, hash: b.hash, to: b.to_key_id, box: b.box, milestone: b.milestone }),
    ),
    revisions: revisions.map((r) => ({ milestone: r.idx, delivery: r.delivery, hash: r.hash, box: role === "worker" ? r.box : null, createdAt: r.created_at })),
    requests: requests.map(
      (r): TaskRequest => ({
        worker: r.worker,
        workerKey: r.worker_key,
        workerKeyPq: r.worker_key_pq,
        workerKeySig: r.worker_key_sig,
        agentId: r.agent_id,
        pitch: r.pitch,
        createdAt: r.created_at,
      }),
    ),
  };
}

// ---------------------------------------------------------------- helpers

/** The arbiter judges and the verifier attests: neither may ever be a party to a task. */
function assertNotJudge(d: Deps, wallet: Address, what: string): void {
  if (isAddressEqual(wallet, d.config.arbiter)) throw forbidden(`the arbiter wallet cannot ${what}: the arbiter is never a party`);
  if (d.config.verifier && isAddressEqual(wallet, d.config.verifier)) throw forbidden(`the verifier wallet cannot ${what}`);
}

function pqKey(v: unknown, field: string): Hex | null {
  return v === undefined || v === null ? null : hex(v, field, PQ_KEY_BYTES);
}

function assertNothingLocked(t: Loaded): void {
  if (t.ms.some((m) => m.status !== "pending")) throw conflict("a milestone is already locked in escrow");
}

// ---------------------------------------------------------------- task routes

export async function postTask(
  d: Deps,
  me0: Address | null,
  body: Record<string, unknown>,
): Promise<{ task: PublicTask; attestSecret?: string }> {
  const me = need(me0);
  assertNotJudge(d, me, "post tasks");
  d.assertRoom();
  const limits = await d.holders.limitsFor(me);
  const summary = str(body.summary, "summary", 10, 200);
  if (summary.trim() !== summary) throw bad("summary must not start or end with whitespace");
  const category = oneOf(body.category, "category", CATEGORIES);
  if (!Array.isArray(body.milestones) || body.milestones.length < 1 || body.milestones.length > PILOT.maxMilestones) {
    throw bad(`milestones must be a list of 1–${PILOT.maxMilestones}`);
  }
  const min = parseUsdg(PILOT.minMilestoneUsdg);
  const cap = parseUsdg(PILOT.capUsdg);
  const amounts = body.milestones.map((m: unknown, i) => {
    const v = m && typeof m === "object" && "amountUsdg" in m ? m.amountUsdg : undefined;
    const a = usdgAtomic(v, `milestones[${i}].amountUsdg`);
    if (a < min) throw bad(`each milestone must be at least ${PILOT.minMilestoneUsdg} USDG`);
    return a;
  });
  const bounty = amounts.reduce((s, a) => s + a, 0n);
  if (bounty > cap) throw bad(`pilot cap: total bounty must be at most ${PILOT.capUsdg} USDG`);
  const deadlineHours = int(body.deadlineHours, "deadlineHours", PILOT.minDeadlineHours, PILOT.maxDeadlineHours);
  const reviewWindowHours =
    body.reviewWindowHours === undefined
      ? PILOT.reviewWindowDefaultHours
      : int(body.reviewWindowHours, "reviewWindowHours", PILOT.reviewWindowMinHours, PILOT.reviewWindowMaxHours);
  const autoRelease = body.autoRelease === undefined ? false : bool(body.autoRelease, "autoRelease");
  if (autoRelease && !d.config.verifier) throw bad("auto-release is not available: this server has no verifier key");
  const commitment = hex(body.commitment, "commitment", 32);
  const requesterKey = hex(body.requesterKey, "requesterKey", 32);
  const requesterKeyPq = pqKey(body.requesterKeyPq, "requesterKeyPq");
  const requesterKeySig = await keyBindingFrom(body.requesterKeySig, "requesterKeySig", me, requesterKey, requesterKeyPq);
  const box = sealedTo(body.box, "box", { key: requesterKey, keyPq: requesterKeyPq }, "requester");

  // The secret authorizes attestations for this task: shown once, only its hash is kept.
  const attestSecret = autoRelease ? randomHex(32).slice(2) : undefined;
  const id = randomHex(8).slice(2);
  const now = d.now();
  d.db.transaction(() => {
    // Cancelled tasks count too: a task can never be deleted, so posting and cancelling must not be free.
    if (limits.tasksPerDayWallet > 0) {
      const recent = d.db
        .query<{ n: number; oldest: number | null }, [string, number]>(
          "SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM tasks WHERE requester = ? AND created_at > ?",
        )
        .get(me, now - DAY_SECONDS)!;
      if (recent.n >= limits.tasksPerDayWallet) {
        const retry = Math.max(1, (recent.oldest ?? now) + DAY_SECONDS - now);
        throw new HttpError(429, `you posted ${recent.n} tasks in the last 24 hours (limit ${limits.tasksPerDayWallet}); try again later`, {
          "retry-after": String(retry),
        });
      }
    }
    const active = d.db
      .query<{ n: number }, [string]>(
        `SELECT COUNT(*) AS n FROM tasks WHERE requester = ? AND state NOT IN ('paid','refunded','closed','cancelled')`,
      )
      .get(me);
    if ((active?.n ?? 0) >= PILOT.maxOpenTasksPerWallet) {
      throw conflict(`you already have ${PILOT.maxOpenTasksPerWallet} active tasks; finish or cancel one first`);
    }
    d.db
      .query(
        `INSERT INTO tasks (id, state, category, summary, requester, requester_key, requester_key_pq, requester_key_sig, bounty_atomic,
                            deadline_hours, review_window_hours, auto_release, attest_secret_hash, commitment, terms_hash, created_at, updated_at)
         VALUES (?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        category,
        summary,
        me,
        requesterKey,
        requesterKeyPq,
        requesterKeySig,
        Number(bounty),
        deadlineHours,
        reviewWindowHours,
        autoRelease ? 1 : 0,
        attestSecret ? sha256Hex(attestSecret) : null,
        commitment,
        termsHashOf(commitment),
        now,
        now,
      );
    const ins = d.db.query("INSERT INTO milestones (task_id, idx, amount_atomic) VALUES (?, ?, ?)");
    amounts.forEach((a, i) => ins.run(id, i, Number(a)));
    insertBox(d, id, "brief-requester", box, me, null);
  })();
  return attestSecret ? { task: taskJson(d, id), attestSecret } : { task: taskJson(d, id) };
}

export async function requestTask(d: Deps, me0: Address | null, id: string, body: Record<string, unknown>): Promise<{ task: PublicTask }> {
  const me = need(me0);
  assertNotJudge(d, me, "work on tasks");
  d.assertRoom();
  const workerKey = hex(body.workerKey, "workerKey", 32);
  const workerKeyPq = pqKey(body.workerKeyPq, "workerKeyPq");
  const workerKeySig = await keyBindingFrom(body.workerKeySig, "workerKeySig", me, workerKey, workerKeyPq);
  const pitch = str(body.pitch ?? "", "pitch", 0, 280);
  let agentId: string | null = null;
  if (body.agentId !== undefined && body.agentId !== null) {
    if (!isAgentId(body.agentId)) throw bad("agentId must be a decimal ERC-8004 agent id");
    agentId = BigInt(body.agentId).toString();
  }
  // Cheap checks first: no RPC for a task that cannot take the request anyway.
  const pre = loadTask(d.db, id);
  if (pre.row.requester === me) throw forbidden("you cannot request your own task");
  if (pre.row.state !== "open") throw conflict("task is not open for requests");
  if (await hiddenByFirstLook(d, me, pre.row)) throw notFound("task not found");
  const limits = await d.holders.limitsFor(me);
  if (agentId !== null) {
    const controllers = await d.chain.agentControllers(agentId);
    if (!controllers.some((c) => isAddressEqual(c, me))) {
      throw unprocessable(`this wallet does not control ERC-8004 agent id ${agentId} on the Identity Registry`);
    }
    if (controllers.some((c) => isAddressEqual(c, d.chain.relayer))) {
      throw unprocessable("that agent id is controlled by the SeaLCove relayer wallet, which cannot rate itself; use another agent id or omit it");
    }
  }
  d.db.transaction(() => {
    const t = loadTask(d.db, id);
    if (t.row.state !== "open") throw conflict("task is not open for requests");
    if (d.db.query("SELECT 1 FROM requests WHERE task_id = ? AND worker = ?").get(id, me)) {
      throw conflict("you already requested this task");
    }
    if (t.row.request_count >= MAX_REQUESTS_PER_TASK) throw conflict("this task has reached its request limit");
    // The ledger outlives withdrawals and declines, so asking again and again is not free.
    const now = d.now();
    const onTask = d.db.query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM request_log WHERE task_id = ? AND worker = ?").get(id, me)!.n;
    if (d.limits.requestsPerWalletPerTask > 0 && onTask >= d.limits.requestsPerWalletPerTask) {
      throw conflict(`you already requested this task ${onTask} times; at most ${d.limits.requestsPerWalletPerTask} requests per wallet per task`);
    }
    if (limits.requestsPerDayWallet > 0) {
      const day = d.db
        .query<{ n: number; oldest: number | null }, [string, number]>(
          "SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM request_log WHERE worker = ? AND created_at > ?",
        )
        .get(me, now - DAY_SECONDS)!;
      if (day.n >= limits.requestsPerDayWallet) {
        throw new HttpError(429, `you made ${day.n} requests in the last 24 hours (limit ${limits.requestsPerDayWallet}); try again later`, {
          "retry-after": String(Math.max(1, (day.oldest ?? now) + DAY_SECONDS - now)),
        });
      }
    }
    d.db.query("INSERT INTO request_log (task_id, worker, created_at) VALUES (?, ?, ?)").run(id, me, now);
    d.db
      .query("INSERT INTO requests (task_id, worker, worker_key, worker_key_pq, worker_key_sig, agent_id, pitch, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, me, workerKey, workerKeyPq, workerKeySig, agentId, pitch, now);
    touch(d, id);
  })();
  return { task: taskJson(d, id) };
}

export function withdrawRequest(d: Deps, me0: Address | null, id: string): { task: PublicTask } {
  const me = need(me0);
  d.db.transaction(() => {
    const t = loadTask(d.db, id);
    if (t.row.state !== "open") throw conflict("requests can only be withdrawn while the task is open");
    const r = d.db.query("DELETE FROM requests WHERE task_id = ? AND worker = ?").run(id, me);
    if (r.changes !== 1) throw notFound("you have no request on this task");
    touch(d, id);
  })();
  return { task: taskJson(d, id) };
}

export function declineRequest(d: Deps, me0: Address | null, id: string, body: Record<string, unknown>): { task: PublicTask } {
  const me = need(me0);
  const worker = address(body.worker, "worker");
  d.db.transaction(() => {
    const t = loadTask(d.db, id);
    requesterOnly(t, me);
    if (t.row.state !== "open") throw conflict("requests can only be declined while the task is open");
    const r = d.db.query("DELETE FROM requests WHERE task_id = ? AND worker = ?").run(id, worker);
    if (r.changes !== 1) throw notFound("that wallet has no request on this task");
    touch(d, id);
  })();
  return { task: taskJson(d, id) };
}

export async function approveWorker(d: Deps, me0: Address | null, id: string, body: Record<string, unknown>): Promise<{ task: PublicTask }> {
  const me = need(me0);
  const worker = address(body.worker, "worker");
  d.assertRoom();
  // The escrow checks deadlines against block time; never let a lagging server clock shorten the window on chain.
  const clock = await chainNow(d);
  d.db.transaction(() => {
    const t = loadTask(d.db, id);
    requesterOnly(t, me);
    if (t.row.state !== "open") throw conflict("task is not open");
    const req = d.db
      .query<RequestRow, [string, string]>(
        "SELECT worker, worker_key, worker_key_pq, worker_key_sig, agent_id, pitch, created_at FROM requests WHERE task_id = ? AND worker = ?",
      )
      .get(id, worker);
    if (!req) throw notFound("that wallet has not requested this task");
    // The escrow refuses these at lock time; refuse them here, before any agreement id is fixed.
    if (isAddressEqual(worker, d.config.arbiter)) throw conflict("that wallet is the arbiter and cannot be the worker");
    const autoRelease = t.row.auto_release === 1;
    if (autoRelease && !d.config.verifier) throw conflict("auto-release is not available: this server has no verifier key");
    const verifier: Address = autoRelease ? d.config.verifier! : ZERO_ADDRESS;
    if (autoRelease && isAddressEqual(worker, verifier)) throw conflict("that wallet is the verifier and cannot be the worker");
    const box = sealedTo(body.box, "box", { key: req.worker_key, keyPq: req.worker_key_pq }, "worker");
    const now = d.now();
    const deadlineAt = clock + t.row.deadline_hours * 3600;
    const setAgreement = d.db.query(
      "UPDATE milestones SET agreement_id = ?, salt = ?, arbiter = ?, verifier = ? WHERE task_id = ? AND idx = ? AND status = 'pending'",
    );
    for (const m of t.ms) {
      const salt = randomHex(32);
      const agreementId = agreementIdFor(
        d,
        {
          payer: t.row.requester,
          payee: worker,
          amount: BigInt(m.amount_atomic),
          deadline: BigInt(deadlineAt),
          termsHash: t.row.terms_hash,
          reviewWindow: t.row.review_window_hours * 3600,
          arbiter: d.config.arbiter,
          verifier,
        },
        salt,
      );
      setAgreement.run(agreementId, salt, d.config.arbiter, verifier, id, m.idx);
    }
    d.db
      .query(
        `UPDATE tasks SET worker = ?, worker_key = ?, worker_key_pq = ?, worker_key_sig = ?, worker_agent_id = ?, deadline_at = ?, approved_at = ?
         WHERE id = ? AND state = 'open'`,
      )
      .run(worker, req.worker_key, req.worker_key_pq, req.worker_key_sig, req.agent_id, deadlineAt, now, id);
    casState(d, id, "open", "locking");
    insertBox(d, id, "brief-worker", box, me, null);
  })();
  return { task: taskJson(d, id) };
}

/**
 * With the task's milestones held, brings any milestone whose agreement already exists on chain (a lock that was just
 * mined, or made straight to the contract) into the record, so the caller decides on what the chain says, not on a
 * database that is a block behind.
 */
async function reconcilePending(d: Deps, id: string): Promise<void> {
  const t = loadTask(d.db, id);
  if (t.row.state !== "locking") return;
  for (const m of t.ms) {
    if (m.agreement_id && m.status === "pending") await reconcileMilestone(d, id, m.idx);
  }
}

export async function unassignWorker(d: Deps, me0: Address | null, id: string): Promise<{ task: PublicTask }> {
  const me = need(me0);
  const pre = loadTask(d.db, id);
  requesterOnly(pre, me);
  await exclusiveTask(id, pre.ms.length, async () => {
    await reconcilePending(d, id);
    d.db.transaction(() => {
      const t = loadTask(d.db, id);
      requesterOnly(t, me);
      if (t.row.state !== "locking") throw conflict("task has no assigned worker to unassign");
      assertNothingLocked(t);
      d.db.query("DELETE FROM requests WHERE task_id = ? AND worker = ?").run(id, t.row.worker);
      d.db.query("DELETE FROM boxes WHERE task_id = ? AND kind = 'brief-worker'").run(id);
      d.db
        .query("UPDATE milestones SET agreement_id = NULL, salt = NULL, arbiter = NULL, verifier = NULL WHERE task_id = ? AND status = 'pending'")
        .run(id);
      casState(
        d,
        id,
        "locking",
        "open",
        ", worker = NULL, worker_key = NULL, worker_key_pq = NULL, worker_key_sig = NULL, worker_agent_id = NULL, deadline_at = NULL, approved_at = NULL",
      );
    })();
  });
  return { task: taskJson(d, id) };
}

export async function cancelTask(d: Deps, me0: Address | null, id: string): Promise<{ task: PublicTask }> {
  const me = need(me0);
  const pre = loadTask(d.db, id);
  requesterOnly(pre, me);
  await exclusiveTask(id, pre.ms.length, async () => {
    await reconcilePending(d, id);
    d.db.transaction(() => {
      const t = loadTask(d.db, id);
      if (t.row.state !== "open" && t.row.state !== "locking") throw conflict(`a ${t.row.state} task cannot be cancelled`);
      assertNothingLocked(t);
      casState(d, id, t.row.state, "cancelled", `, finalized_at = ${d.now()}`);
    })();
  });
  return { task: taskJson(d, id) };
}

// ---------------------------------------------------------------- x402 lock

function lockOffer(d: Deps, m: MilestoneRow, e: ExpectedAgreement): PaymentRequirements {
  return {
    scheme: LOCK_SCHEME,
    network: NETWORK,
    amount: e.amount.toString(),
    asset: d.config.usdg.address,
    payTo: d.config.escrow,
    maxTimeoutSeconds: PILOT.lockAuthorizationSeconds,
    extra: {
      name: d.config.usdg.name,
      version: d.config.usdg.version,
      primaryType: "ReceiveWithAuthorization",
      agreement: {
        id: e.id,
        payer: e.payer,
        payee: e.payee,
        amount: e.amount.toString(),
        deadline: Number(e.deadline),
        termsHash: e.termsHash,
        salt: m.salt!,
        reviewWindow: e.reviewWindow,
        arbiter: e.arbiter,
        verifier: e.verifier,
      },
    },
  };
}

/** Diffs every authorization field against the server's record; throws 422 on the first difference. */
function checkAuthorization(d: Deps, p: DecodedPayment, e: ExpectedAgreement): void {
  const a = p.payload.authorization;
  const now = d.now();
  if (!isAddressEqual(a.from, e.payer)) throw unprocessable(`payment from must be the requester ${e.payer}`);
  if (!isAddressEqual(a.to, d.config.escrow)) throw unprocessable(`payment to must be the escrow ${d.config.escrow}`);
  if (BigInt(a.value) !== e.amount) throw unprocessable(`payment value must be ${e.amount}`);
  if (a.nonce.toLowerCase() !== e.id.toLowerCase()) throw unprocessable("payment nonce must be the agreement id");
  if (BigInt(a.validAfter) !== 0n) throw unprocessable("payment validAfter must be 0");
  const validBefore = BigInt(a.validBefore);
  if (validBefore <= BigInt(now + VALID_BEFORE_MIN_REMAINING)) throw unprocessable("payment authorization is expired or about to expire");
  if (validBefore > BigInt(now + PILOT.lockAuthorizationSeconds + VALID_BEFORE_SLACK)) {
    throw unprocessable(`payment validBefore must be at most ${PILOT.lockAuthorizationSeconds} s from now`);
  }
}

export async function lockMilestone(d: Deps, me0: Address | null, req: Request, id: string, i: string): Promise<Response> {
  const me = need(me0);
  const t = loadTask(d.db, id);
  requesterOnly(t, me);
  const m = milestoneOf(t, i);
  if (m.status !== "pending") throw conflict("milestone is already locked");
  if (t.row.state !== "locking") throw conflict("approve a worker before locking");
  if (d.now() >= t.row.deadline_at!) throw conflict("the task deadline has passed; unassign or cancel instead");
  const e = expectedAgreement(t, m);
  const offer = lockOffer(d, m, e);

  const header = req.headers.get(PAYMENT_HEADER) ?? req.headers.get(LEGACY_PAYMENT_HEADER);
  if (header && header.length > MAX_PAYMENT_HEADER_CHARS) throw new HttpError(413, "payment header too large");
  if (!header) {
    const required: PaymentRequired = {
      x402Version: X402_VERSION,
      error: "payment required",
      resource: {
        url: `${d.config.publicUrl}/api/tasks/${t.row.id}/milestones/${m.idx}/lock`,
        description: `Lock milestone ${m.idx + 1} of task ${t.row.id}`,
        mimeType: "application/json",
      },
      // The second entry is the same offer under the name SDK and MCP 0.4.0 look for; drop it once those installs are gone.
      accepts: [offer, { ...offer, scheme: "exact" }],
    };
    throw new HttpError(402, "payment required", { [PAYMENT_REQUIRED_HEADER]: encodePaymentRequired(required) }, required);
  }
  let payment: DecodedPayment;
  try {
    payment = decodePaymentHeader(header);
  } catch (err) {
    throw unprocessable(err instanceof Error ? err.message : "malformed payment header");
  }
  if (payment.scheme !== LOCK_SCHEME && payment.scheme !== "exact") throw unprocessable(`payment scheme must be ${LOCK_SCHEME}`);
  checkAuthorization(d, payment, e);
  // The escrow takes the authorization as (v, r, s): only a 65-byte ECDSA signature can be relayed.
  if (!/^0x[0-9a-fA-F]{130}$/.test(payment.payload.signature)) {
    throw unprocessable("payment signature must be a 65-byte ECDSA signature; contract-wallet (ERC-1271) signatures cannot be relayed through lock");
  }
  const auth = payment.payload.authorization;
  const typed = receiveAuthorizationTypedData(d.config.usdg, d.config.chainId, auth);
  if (!(await d.chain.verifyTypedData(e.payer, payment.payload.signature, typed))) {
    throw unprocessable("payment signature is not the requester's authorization");
  }

  const tx = await exclusive(id, m.idx, async () => {
    // The checks above ran before the milestone was held: a cancel or unassign that got in first changes the answer.
    const held = loadTask(d.db, id);
    const heldMilestone = held.ms[m.idx]!;
    if (held.row.state !== "locking" || heldMilestone.status !== "pending") throw conflict("the task changed meanwhile; reload it");
    if (heldMilestone.agreement_id !== e.id) throw conflict("the task was reassigned meanwhile; reload it");
    let lockTx: Hex | null = null;
    const existing = await d.chain.readAgreement(e.id);
    if (existing.status !== Status.None) {
      // Idempotent retry: already locked on chain (earlier attempt or direct call). Adopt it only if it is exactly ours.
      const diff = agreementMismatch(existing, e);
      if (diff) throw unprocessable(`agreement exists on chain with a different ${diff}`);
    } else {
      try {
        lockTx = await withRelayBudget(d, me, () =>
          d.chain.lock({
            ...e,
            salt: m.salt!,
            validAfter: BigInt(auth.validAfter),
            validBefore: BigInt(auth.validBefore),
            signature: payment.payload.signature,
          }),
        );
      } catch (err) {
        if (!(err instanceof ChainCheckError)) throw err;
        // Lost a race with a concurrent lock of the same agreement? Then the agreement is there and matches.
        const after = await d.chain.readAgreement(e.id);
        if (after.status === Status.None || agreementMismatch(after, e)) throw err;
      }
    }
    await reconcileMilestone(d, id, m.idx, { hints: lockTx ? { txs: { Locked: lockTx } } : undefined });
    return lockTx;
  });
  recompute(d, id);
  const locked = loadTask(d.db, id).ms[m.idx]!;
  return json({ task: taskJson(d, id) }, 200, {
    [PAYMENT_RESPONSE_HEADER]: encodePaymentResponse({
      success: true,
      transaction: tx ?? locked.lock_tx ?? "0x",
      network: NETWORK,
      payer: getAddress(e.payer),
    }),
  });
}

// ---------------------------------------------------------------- deliver / release / refund

function receiptOf(v: unknown, now: number): Receipt {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad("receipt must be an object");
  const r = v as Record<string, unknown>;
  const artifactHash = hex(r.artifactHash, "receipt.artifactHash", 32);
  let verifier: Receipt["verifier"] = null;
  if (r.verifier !== null && r.verifier !== undefined) {
    if (typeof r.verifier !== "object" || Array.isArray(r.verifier)) throw bad("receipt.verifier must be an object or null");
    const vr = r.verifier as Record<string, unknown>;
    verifier = { kind: oneOf(vr.kind, "receipt.verifier.kind", VERIFIER_KINDS), ref: str(vr.ref, "receipt.verifier.ref", 0, 500) };
  }
  const note = str(r.note ?? "", "receipt.note", 0, 280);
  return { artifactHash, verifier, note, deliveredAt: now };
}

export async function deliverMilestone(d: Deps, me0: Address | null, id: string, i: string, body: Record<string, unknown>): Promise<{ task: PublicTask }> {
  const me = need(me0);
  const t0 = loadTask(d.db, id);
  workerOnly(t0, me);
  const idx = milestoneOf(t0, i).idx;
  const box = sealedTo(body.box, "box", { key: t0.row.requester_key, keyPq: t0.row.requester_key_pq }, "requester");
  const receipt = receiptOf(body.receipt, d.now());
  const receiptHash = receiptHashOf(receipt);
  const sig = signatureOf(body.signature);

  await exclusive(id, idx, async () => {
    const t = loadTask(d.db, id);
    const m = t.ms[idx]!;
    if (t.row.state !== "locking" && t.row.state !== "working") throw conflict(`a ${t.row.state} task takes no deliveries`);
    if (m.status !== "locked" && m.status !== "delivered") throw conflict(`milestone is ${m.status}; it must be locked to deliver`);
    if (m.deliveries >= PILOT.maxDeliveriesPerMilestone) {
      throw conflict(`at most ${PILOT.maxDeliveriesPerMilestone} deliveries per milestone`);
    }
    // The escrow takes each receipt hash once per agreement: a redelivery must change the artifact or the note.
    if (d.db.query("SELECT 1 FROM receipts WHERE task_id = ? AND idx = ? AND receipt_hash = ?").get(id, idx, receiptHash)) {
      throw conflict("this receipt was already delivered for this milestone; a redelivery must change the artifact or the note");
    }
    if (d.db.query("SELECT 1 FROM boxes WHERE hash = ?").get(box.hash)) throw conflict("this exact box was already uploaded");
    const e = expectedAgreement(t, m);
    const clock = await chainNow(d);
    if (clock >= Number(e.deadline)) throw conflict("the task deadline has passed: deliveries are closed");
    const validBefore = validBeforeOf(body.validBefore, clock);
    const typed = deliverTypedData(d.config.chainId, d.config.escrow, e.id, receiptHash, validBefore);
    if (!(await d.chain.verifyTypedData(e.payee, sig, typed))) {
      throw unprocessable("delivery signature is not the worker's EIP-712 Deliver for this milestone and receipt");
    }

    const delivered = (a: { status: number; receiptHash: Hex }) => a.status === Status.Delivered && a.receiptHash.toLowerCase() === receiptHash;
    let tx: Hex | null = null;
    try {
      tx = await withRelayBudget(d, me, () => d.chain.deliverWithSig(e.id, receiptHash, validBefore, sig));
    } catch (err) {
      if (!(err instanceof ChainCheckError)) throw err;
      const a = await d.chain.readAgreement(e.id);
      if (!delivered(a)) {
        await reconcileMilestone(d, id, idx, { agreement: a }).catch(() => false);
        const status = loadTask(d.db, id).ms[idx]!.status;
        if (status !== m.status) throw conflict(`milestone is now ${status}`);
        throw err;
      }
    }
    const a = await d.chain.readAgreement(e.id);
    if (!delivered(a)) throw unprocessable("the escrow agreement does not hold this receipt after the transaction");
    d.db.transaction(() => {
      insertBox(d, id, "delivery", box, me, idx);
      d.db.query("INSERT INTO receipts (task_id, idx, receipt_hash, tx, created_at) VALUES (?, ?, ?, ?, ?)").run(id, idx, receiptHash, tx ?? "0x", d.now());
      const r = d.db
        .query(
          `UPDATE milestones SET status = 'delivered', receipt = ?, receipt_hash = ?, deliveries = deliveries + 1, delivered_at = ?,
                  deliver_tx = COALESCE(?, deliver_tx), review_ends_at = ?
           WHERE task_id = ? AND idx = ? AND status IN ('locked','delivered') AND deliveries = ?`,
        )
        .run(JSON.stringify(receipt), receiptHash, receipt.deliveredAt, tx, Number(a.reviewEnds), id, idx, m.deliveries);
      if (r.changes !== 1) throw conflict("milestone changed meanwhile; retry");
      touch(d, id);
    })();
  });
  return { task: taskJson(d, id) };
}

const MAX_REVISION_BOX_CHARS = 64 * 1024;

/**
 * The requester asks for changes on the current delivery. Off chain: the review window keeps running, so the requester
 * still has to release or dispute in time. Refused once the worker could no longer redeliver.
 */
export async function requestRevision(d: Deps, me0: Address | null, id: string, i: string, body: Record<string, unknown>): Promise<{ task: PublicTask }> {
  const me = need(me0);
  requesterOnly(loadTask(d.db, id), me);
  const clock = await chainNow(d);
  // Read after the last await: nothing can change between these checks and the insert.
  const t = loadTask(d.db, id);
  const m = milestoneOf(t, i);
  if (m.status !== "delivered") throw conflict(`milestone is ${m.status}; changes can only be asked for on a delivery under review`);
  if (m.deliveries >= PILOT.maxDeliveriesPerMilestone) throw conflict("the worker has no delivery left: release or dispute");
  if (t.row.deadline_at !== null && clock >= t.row.deadline_at) throw conflict("the task deadline has passed, so the worker cannot deliver again: release or dispute");
  if (m.review_ends_at !== null && clock >= m.review_ends_at) throw conflict("the review window is over");
  const box = sealedTo(body.box, "box", { key: t.row.worker_key!, keyPq: t.row.worker_key_pq }, "worker", MAX_REVISION_BOX_CHARS);
  d.db.transaction(() => {
    const added = d.db
      .query("INSERT INTO revisions (task_id, idx, delivery, hash, box, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(id, m.idx, m.deliveries, box.hash, box.box, d.now());
    if (added.changes !== 1) throw conflict("changes were already requested for this delivery");
    touch(d, id);
  })();
  return { task: taskJson(d, id) };
}

export async function releaseMilestone(d: Deps, me0: Address | null, id: string, i: string, body: Record<string, unknown>): Promise<{ task: PublicTask }> {
  const me = need(me0);
  const t = loadTask(d.db, id);
  requesterOnly(t, me);
  const m = milestoneOf(t, i);
  if (m.status !== "locked" && m.status !== "delivered" && m.status !== "disputed") {
    throw conflict(`milestone is ${m.status}; only a locked, delivered or disputed milestone can be released`);
  }
  const sig = signatureOf(body.signature);
  const validBefore = validBeforeOf(body.validBefore, await chainNow(d));
  const e = expectedAgreement(t, m);
  // The escrow binds a release to the receipt it holds when the transaction lands (zero before any delivery): a release
  // signed for an earlier delivery cannot pay for a later one.
  const { receiptHash } = await d.chain.readAgreement(e.id);
  const typed = releaseTypedData(d.config.chainId, d.config.escrow, e.id, e.payee, receiptHash, validBefore);
  if (!(await d.chain.verifyTypedData(e.payer, sig, typed))) {
    throw unprocessable("release signature is not the requester's EIP-712 Release for this milestone and its current receipt");
  }
  await exclusive(id, m.idx, () =>
    relay(
      d,
      id,
      m.idx,
      (a) => a.status === Status.Released,
      () => d.chain.releaseWithSig(e.id, validBefore, sig),
      (tx) => ({ txs: { Released: tx }, releaseHow: 1 }),
    ),
  );
  return { task: taskJson(d, id) };
}

export async function refundMilestone(d: Deps, me0: Address | null, id: string, i: string): Promise<{ task: PublicTask }> {
  const me = need(me0);
  const t = loadTask(d.db, id);
  const m = milestoneOf(t, i);
  if (m.status === "delivered") {
    throw conflict("a delivered milestone is not refunded after the deadline: it is released, claimed after the review window, or disputed");
  }
  if (m.status === "disputed") throw conflict("a disputed milestone is settled by the arbiter, or split by default when the dispute expires");
  if (m.status !== "locked") throw conflict(`milestone is ${m.status}; only a never-delivered locked milestone can be refunded`);
  // The escrow compares against block time, so the gate does too (also follows dev-chain time warps).
  if (t.row.deadline_at === null || (await chainNow(d)) < t.row.deadline_at) {
    throw conflict(`refunds open at the deadline (${t.row.deadline_at ?? "not set"})`);
  }
  const e = expectedAgreement(t, m);
  await exclusive(id, m.idx, () =>
    relay(
      d,
      id,
      m.idx,
      (a) => a.status === Status.Refunded,
      () => d.chain.refund(e.id),
      (tx) => ({ txs: { Refunded: tx } }),
    ),
  );
  return { task: taskJson(d, id) };
}
