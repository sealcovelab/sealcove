import { timingSafeEqual } from "node:crypto";
import { isAddressEqual, type Address } from "viem";
import {
  ESCROW_LIMITS,
  Status,
  attestTypedData,
  disputeTypedData,
  formatUsdg,
  keyId,
  resolveTypedData,
  sha256Hex,
  type Hex,
  type PublicTask,
  type Receipt,
} from "@sealcove/core";
import { ATTESTATION_VALIDITY_SECONDS } from "./chain.ts";
import { keyBindingFrom } from "./keysig.ts";
import { HttpError, bad, conflict, forbidden, hex, signature as signatureOf, unprocessable } from "./http.ts";
import {
  MAX_EVIDENCE_BOX_CHARS,
  chainNow,
  exclusive,
  expectedAgreement,
  insertBox,
  loadTask,
  milestoneOf,
  need,
  requesterOnly,
  sealedTo,
  taskJson,
  touch,
  validBeforeOf,
  workerOnly,
  type BoxRecipient,
  type Deps,
  type MilestoneRow,
} from "./model.ts";
import { reconcileMilestone, relay } from "./sync.ts";

const PQ_KEY_BYTES = 1216;

// ---------------------------------------------------------------- arbiter keys

export function arbiterKeys(d: Deps): { key: Hex; keyPq: Hex; keySig: Hex | null } | null {
  const row = d.db
    .query<{ key: Hex; key_pq: Hex; key_sig: Hex | null }, [string]>("SELECT key, key_pq, key_sig FROM arbiter_keys WHERE address = ?")
    .get(d.config.arbiter);
  return row ? { key: row.key, keyPq: row.key_pq, keySig: row.key_sig } : null;
}

function arbiterOnly(d: Deps, me0: Address | null): Address {
  const me = need(me0);
  if (!isAddressEqual(me, d.config.arbiter)) throw forbidden("only the arbiter wallet can do this");
  return me;
}

/** Evidence is sealed to the arbiter's registered keys; until they exist nobody can file any. */
function arbiterRecipient(d: Deps): BoxRecipient {
  const keys = arbiterKeys(d);
  if (!keys) throw conflict("the arbiter has not registered sealing keys yet");
  return keys;
}

/** The id evidence carries when it is sealed to these keys (what `boxes.to_key_id` holds). */
const evidenceKeyId = (keys: BoxRecipient): Hex => keyId(keys.keyPq ?? keys.key).toLowerCase() as Hex;

export async function registerArbiterKey(
  d: Deps,
  me0: Address | null,
  body: Record<string, unknown>,
): Promise<{ arbiter: Address; key: Hex; keyPq: Hex; keySig: Hex | null }> {
  const me = arbiterOnly(d, me0);
  const key = hex(body.key, "key", 32);
  const keyPq = hex(body.keyPq, "keyPq", PQ_KEY_BYTES);
  const keySig = await keyBindingFrom(body.keySig, "keySig", me, key, keyPq);
  d.db.transaction(() => {
    const current = arbiterKeys(d);
    if (current && (current.key !== key || current.keyPq !== keyPq)) {
      // Evidence on file is sealed to the keys it was filed under; swapping them would strand it.
      const open = d.db
        .query<{ n: number }, [string]>(
          `SELECT COUNT(*) AS n FROM boxes b JOIN milestones m ON m.task_id = b.task_id AND m.idx = b.milestone
           WHERE b.kind IN ('dispute','response') AND m.status = 'disputed' AND b.to_key_id = ?`,
        )
        .get(evidenceKeyId(current));
      if ((open?.n ?? 0) > 0) throw conflict("the arbiter keys cannot change while a dispute with evidence is open");
    }
    d.db
      .query(
        `INSERT INTO arbiter_keys (address, key, key_pq, key_sig, registered_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(address) DO UPDATE SET key = excluded.key, key_pq = excluded.key_pq, key_sig = excluded.key_sig,
                                            registered_at = excluded.registered_at`,
      )
      .run(me, key, keyPq, keySig, d.now());
  })();
  return { arbiter: me, key, keyPq, keySig };
}

// ---------------------------------------------------------------- dispute / respond

export async function disputeMilestone(
  d: Deps,
  me0: Address | null,
  id: string,
  i: string,
  body: Record<string, unknown>,
): Promise<{ task: PublicTask }> {
  const me = need(me0);
  const t0 = loadTask(d.db, id);
  requesterOnly(t0, me);
  const idx = milestoneOf(t0, i).idx;
  if (body.reason !== undefined) {
    throw bad("do not send the reason in the clear: put it inside the evidence box, which only the arbiter can open");
  }
  const box = sealedTo(body.box, "box", arbiterRecipient(d), "arbiter", MAX_EVIDENCE_BOX_CHARS);

  await exclusive(id, idx, async () => {
    const t = loadTask(d.db, id);
    const m = t.ms[idx]!;
    if (m.status === "disputed") {
      // Disputed already (straight on chain, or an earlier attempt whose evidence was lost): attach the evidence only.
      if (hasEvidence(d, id, idx, "dispute", box.to)) throw conflict("you already filed evidence for this dispute");
      d.db.transaction(() => {
        insertBox(d, id, "dispute", box, me, idx);
        touch(d, id);
      })();
      return;
    }
    if (m.status !== "delivered") throw conflict(`milestone is ${m.status}; only a delivered milestone can be disputed`);
    const clock = await chainNow(d);
    if (m.review_ends_at === null || clock >= m.review_ends_at) {
      throw conflict("the review window is over: a dispute can only be opened while it is running");
    }
    const e = expectedAgreement(t, m);
    const sig = signatureOf(body.signature);
    const validBefore = validBeforeOf(body.validBefore, clock);
    // The escrow binds a dispute to the delivery it holds when the transaction lands: a dispute signed for an earlier
    // delivery cannot dispute a redelivery.
    const { receiptHash } = await d.chain.readAgreement(e.id);
    if (!(await d.chain.verifyTypedData(e.payer, sig, disputeTypedData(d.config.chainId, d.config.escrow, e.id, receiptHash, validBefore)))) {
      throw unprocessable("dispute signature is not the requester's EIP-712 Dispute for this milestone and its current delivery");
    }
    if (d.db.query("SELECT 1 FROM boxes WHERE hash = ?").get(box.hash)) throw conflict("this exact box was already uploaded");
    await relay(
      d,
      id,
      idx,
      (a) => a.status === Status.Disputed,
      () => d.chain.disputeWithSig(e.id, validBefore, sig),
      (tx) => ({ txs: { Disputed: tx } }),
    );
    d.db.transaction(() => {
      insertBox(d, id, "dispute", box, me, idx);
      touch(d, id);
    })();
  });
  return { task: taskJson(d, id) };
}

/** True when this side already filed evidence sealed to `to`: after `reassignArbiter` the new arbiter's keys need their own. */
function hasEvidence(d: Deps, id: string, idx: number, kind: "dispute" | "response", to: Hex): boolean {
  return !!d.db.query("SELECT 1 FROM boxes WHERE task_id = ? AND milestone = ? AND kind = ? AND to_key_id = ?").get(id, idx, kind, to);
}

export async function respondMilestone(
  d: Deps,
  me0: Address | null,
  id: string,
  i: string,
  body: Record<string, unknown>,
): Promise<{ task: PublicTask }> {
  const me = need(me0);
  const t0 = loadTask(d.db, id);
  workerOnly(t0, me);
  const idx = milestoneOf(t0, i).idx;
  const box = sealedTo(body.box, "box", arbiterRecipient(d), "arbiter", MAX_EVIDENCE_BOX_CHARS);

  await exclusive(id, idx, async () => {
    // The payer may have disputed straight on chain: catch the record up before judging the state.
    if (loadTask(d.db, id).ms[idx]!.status === "delivered") await reconcileMilestone(d, id, idx);
    const m = loadTask(d.db, id).ms[idx]!;
    if (m.status !== "disputed") throw conflict(`milestone is ${m.status}; a response is only possible while it is disputed`);
    if (hasEvidence(d, id, idx, "response", box.to)) throw conflict("you already responded to this dispute");
    d.db.transaction(() => {
      insertBox(d, id, "response", box, me, idx);
      touch(d, id);
    })();
  });
  return { task: taskJson(d, id) };
}

// ---------------------------------------------------------------- claim / expire / attest

export async function claimMilestone(d: Deps, me0: Address | null, id: string, i: string): Promise<{ task: PublicTask }> {
  need(me0);
  const t = loadTask(d.db, id);
  const m = milestoneOf(t, i);
  if (m.status === "disputed") throw conflict("a disputed milestone is settled by the arbiter, not claimed");
  if (m.status !== "delivered") throw conflict(`milestone is ${m.status}; only a delivered milestone can be claimed`);
  if (m.review_ends_at === null || (await chainNow(d)) < m.review_ends_at) {
    throw conflict(`the review window is still open until ${m.review_ends_at ?? "its delivery is recorded"}`);
  }
  const e = expectedAgreement(t, m);
  await exclusive(id, m.idx, () =>
    relay(
      d,
      id,
      m.idx,
      (a) => a.status === Status.Released,
      () => d.chain.claim(e.id),
      (tx) => ({ txs: { Released: tx }, releaseHow: 2 }),
    ),
  );
  return { task: taskJson(d, id) };
}

export async function expireDispute(d: Deps, me0: Address | null, id: string, i: string): Promise<{ task: PublicTask }> {
  need(me0);
  const t = loadTask(d.db, id);
  const m = milestoneOf(t, i);
  if (m.status !== "disputed" || m.disputed_at === null) throw conflict(`milestone is ${m.status}; only a disputed milestone can expire`);
  const expiresAt = m.disputed_at + ESCROW_LIMITS.arbiterTimeoutSeconds;
  if ((await chainNow(d)) < expiresAt) throw conflict(`the arbiter has until ${expiresAt} to rule`);
  const e = expectedAgreement(t, m);
  // What the escrow pays the worker when nobody ruled in time: `timeoutPayeeBps` of the amount, rounded down.
  const toPayee = (BigInt(m.amount_atomic) * BigInt(ESCROW_LIMITS.timeoutPayeeBps)) / 10_000n;
  await exclusive(id, m.idx, () =>
    relay(
      d,
      id,
      m.idx,
      (a) => a.status === (toPayee === 0n ? Status.Refunded : Status.Split),
      () => d.chain.expireDispute(e.id),
      (tx) => ({ txs: { DisputeExpired: tx, Resolved: tx, Refunded: tx }, toPayee }),
    ),
  );
  return { task: taskJson(d, id) };
}

function bearer(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  return auth.slice(7).trim() || null;
}

/** Constant-time comparison of two equal-length hex digests. */
function sameDigest(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * The server's verifier key vouches for a delivery, on the word of whoever holds the task's attest secret
 * (the requester's CI or agent): it is the requester's own opt-in, and only for the exact receipt on chain.
 */
export async function attestMilestone(
  d: Deps,
  req: Request,
  id: string,
  i: string,
  body: Record<string, unknown>,
): Promise<{ task: PublicTask }> {
  const t = loadTask(d.db, id);
  const m = milestoneOf(t, i);
  if (t.row.auto_release !== 1 || !t.row.attest_secret_hash) throw conflict("this task did not enable auto-release");
  const secret = bearer(req);
  if (!secret || secret.length > 128) throw new HttpError(401, "send the task's attest secret as Authorization: Bearer <secret>");
  if (!sameDigest(sha256Hex(secret), t.row.attest_secret_hash)) throw forbidden("wrong attest secret");
  const receiptHash = hex(body.receiptHash, "receiptHash", 32);
  if (m.status !== "delivered") throw conflict(`milestone is ${m.status}; only a delivered milestone can be attested`);
  if (!d.chain.verifier || !m.verifier || !isAddressEqual(m.verifier, d.chain.verifier)) {
    throw conflict("this milestone's agreement does not name this server's verifier");
  }
  const e = expectedAgreement(t, m);
  const onChain = await d.chain.readAgreement(e.id);
  if (onChain.status !== Status.Delivered) throw conflict("the escrow agreement is not in the delivered state");
  if (onChain.receiptHash.toLowerCase() !== receiptHash) throw conflict("receiptHash is not the receipt currently on chain for this milestone");
  // Signed now and relayed at once: the attestation only needs to outlive the transaction.
  const validBefore = BigInt((await chainNow(d)) + ATTESTATION_VALIDITY_SECONDS);
  const sig = await d.chain.signAttestation(e.id, receiptHash, validBefore);
  // Belt and braces: never relay a signature the verifier's own typed data would not validate.
  if (!(await d.chain.verifyTypedData(d.chain.verifier, sig, attestTypedData(d.config.chainId, d.config.escrow, e.id, receiptHash, validBefore)))) {
    throw unprocessable("the verifier key produced an invalid attestation");
  }
  await exclusive(id, m.idx, () =>
    relay(
      d,
      id,
      m.idx,
      (a) => a.status === Status.Released,
      () => d.chain.releaseWithAttestation(e.id, receiptHash, validBefore, sig),
      (tx) => ({ txs: { Released: tx }, releaseHow: 3 }),
    ),
  );
  return { task: taskJson(d, id) };
}

// ---------------------------------------------------------------- arbiter console

export interface ArbiterCase {
  taskId: string;
  milestone: number;
  summary: string;
  requester: Address;
  worker: Address;
  amountUsdg: string;
  amountAtomic: string;
  agreementId: Hex;
  termsHash: Hex;
  openedAt: number;
  expiresAt: number;
  disputeTx: Hex | null;
  receipt: Receipt | null;
  deliveries: number;
  /** Sealed to the arbiter's keys; oldest first. */
  evidence: { side: "requester" | "worker"; kind: "dispute" | "response"; hash: Hex; to: Hex; box: string; author: Address; createdAt: number }[];
}

interface CaseRow extends MilestoneRow {
  summary: string;
  requester: Address;
  worker: Address;
  terms_hash: Hex;
}

export function arbiterCases(d: Deps, me0: Address | null): { cases: ArbiterCase[] } {
  const me = arbiterOnly(d, me0);
  const rows = d.db
    .query<CaseRow, [string]>(
      `SELECT m.*, (SELECT COUNT(*) FROM boxes b WHERE b.task_id = m.task_id AND b.milestone = m.idx AND b.kind IN ('dispute','response')) AS evidence,
              t.summary, t.requester, t.worker, t.terms_hash
       FROM milestones m JOIN tasks t ON t.id = m.task_id
       WHERE m.status = 'disputed' AND m.arbiter = ? ORDER BY m.disputed_at, m.task_id, m.idx`,
    )
    .all(me);
  // Only evidence sealed to the keys the arbiter holds now: a dispute handed over by `reassignArbiter` carries boxes the
  // new arbiter cannot open, and the parties file theirs again.
  const keys = arbiterKeys(d);
  const to = keys ? evidenceKeyId(keys) : "";
  const boxes = d.db.query<
    { kind: "dispute" | "response"; hash: Hex; to_key_id: Hex; box: string; author: Address; created_at: number },
    [string, number, string]
  >("SELECT kind, hash, to_key_id, box, author, created_at FROM boxes WHERE task_id = ? AND milestone = ? AND kind IN ('dispute','response') AND to_key_id = ? ORDER BY created_at, rowid");
  return {
    cases: rows.map((r) => ({
      taskId: r.task_id,
      milestone: r.idx,
      summary: r.summary,
      requester: r.requester,
      worker: r.worker,
      amountUsdg: formatUsdg(BigInt(r.amount_atomic)),
      amountAtomic: String(r.amount_atomic),
      agreementId: r.agreement_id!,
      termsHash: r.terms_hash,
      openedAt: r.disputed_at!,
      expiresAt: r.disputed_at! + ESCROW_LIMITS.arbiterTimeoutSeconds,
      disputeTx: r.dispute_tx,
      receipt: r.receipt ? (JSON.parse(r.receipt) as Receipt) : null,
      deliveries: r.deliveries,
      evidence: boxes.all(r.task_id, r.idx, to).map((b) => ({
        side: b.kind === "dispute" ? "requester" : "worker",
        kind: b.kind,
        hash: b.hash,
        to: b.to_key_id,
        box: b.box,
        author: b.author,
        createdAt: b.created_at,
      })),
    })),
  };
}

/** Atomic USDG amount from a decimal string or a safe JSON integer. */
function atomic(v: unknown, field: string): bigint {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^\d{1,30}$/.test(v)) return BigInt(v);
  throw bad(`${field} must be a non-negative integer (USDG atomic units) as a decimal string`);
}

export async function resolveMilestone(
  d: Deps,
  me0: Address | null,
  id: string,
  i: string,
  body: Record<string, unknown>,
): Promise<{ task: PublicTask }> {
  const me = arbiterOnly(d, me0);
  let t = loadTask(d.db, id);
  let m = milestoneOf(t, i);
  if (m.status !== "disputed") throw conflict(`milestone is ${m.status}; only a disputed milestone can be resolved`);
  // The escrow owner may hand a dispute to the current arbiter (`reassignArbiter`): the chain says who holds it, and the
  // record catches up before anyone is refused or let through.
  const holder = (await d.chain.readAgreement(m.agreement_id!)).arbiter;
  if (!isAddressEqual(holder, m.arbiter!)) {
    await exclusive(id, m.idx, () => reconcileMilestone(d, id, m.idx));
    t = loadTask(d.db, id);
    m = milestoneOf(t, i);
    if (m.status !== "disputed") throw conflict(`milestone is ${m.status}; only a disputed milestone can be resolved`);
  }
  if (!isAddressEqual(holder, me)) throw forbidden("you are not the arbiter of this agreement");
  const amount = BigInt(m.amount_atomic);
  const toPayee = atomic(body.toPayeeAtomic, "toPayeeAtomic");
  if (toPayee > amount) throw bad(`toPayeeAtomic must be between 0 and ${amount}`);
  const sig = signatureOf(body.signature);
  const clock = await chainNow(d);
  // Rulings close at the deadline `expireDispute` opens: from then on only the timeout split is possible.
  const rulingEnds = m.disputed_at! + ESCROW_LIMITS.arbiterTimeoutSeconds;
  if (clock >= rulingEnds) throw conflict("the ruling window closed; the dispute can only expire into the default split");
  const validBefore = validBeforeOf(body.validBefore, clock);
  const e = expectedAgreement(t, m);
  if (!(await d.chain.verifyTypedData(me, sig, resolveTypedData(d.config.chainId, d.config.escrow, e.id, toPayee, validBefore)))) {
    throw unprocessable("resolve signature is not the arbiter's EIP-712 Resolve for this milestone and amount");
  }
  const want = toPayee === amount ? Status.Released : toPayee === 0n ? Status.Refunded : Status.Split;
  await exclusive(id, m.idx, async () => {
    await relay(
      d,
      id,
      m.idx,
      (a) => a.status === want,
      () => d.chain.resolveWithSig(e.id, toPayee, validBefore, sig),
      (tx) => ({ txs: { Released: tx, Refunded: tx, Resolved: tx }, releaseHow: 4, toPayee }),
    );
    const after = loadTask(d.db, id).ms[m.idx]!;
    if (after.paid_atomic !== Number(toPayee)) {
      throw conflict(`this milestone was already settled differently (the worker received ${after.paid_atomic} of ${amount})`);
    }
  });
  return { task: taskJson(d, id) };
}
