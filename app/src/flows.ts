import {
  NETWORK,
  LOCK_SCHEME,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  PILOT,
  X402_VERSION,
  checkBriefAgainstTask,
  checkKeyBinding,
  checkLockOffer,
  commitmentOf,
  decodePaymentRequired,
  decodePaymentResponse,
  encodePaymentHeader,
  fromBase64,
  fromUtf8,
  normUsdg,
  openBoxAny,
  openBoxAnyText,
  type RevisionNote,
  parseUsdg,
  receiptHashOf,
  receiveAuthorizationTypedData,
  releaseTypedData,
  deliverTypedData,
  disputeTypedData,
  resolveTypedData,
  sealTo,
  sha256Hex,
  signatureDeadline,
  termsHashOf,
  toBase64,
  utf8,
  type Brief,
  type Delivery,
  type DeliveryArtifact,
  type Hex,
  type OfferAgreement,
  type PaymentRequired,
  type PaymentRequirements,
  type ReceiveAuthorization,
  type TaskBox,
  type TaskDetail,
  type TaskRequest,
  type Verifier,
} from "@sealcove/core";
import { getAddress, zeroHash } from "viem";
import { api, errorOf } from "./api.ts";
import { cfg, sameAddr, setState, state, subscribe } from "./state.ts";
import { keyBinding, sealingKeys, signer } from "./wallet.ts";
import { browserKeyPins } from "./key-pins.ts";
import { ensurePins, type Pins } from "./pins.ts";
import { nowSec, shortAddr } from "./format.ts";
import { InputError } from "./ui.ts";

/* Decrypted material lives in memory only, keyed by box hash, and is dropped with the sealing key. */
const briefs = new Map<string, { brief: Brief; text: string }>();
const deliveries = new Map<string, OpenedDelivery>();
subscribe((changed) => {
  if (changed.includes("sealing") && !state.sealing) {
    briefs.clear();
    deliveries.clear();
  }
});

/** Server limit on a sealed box (api MAX_BOX_CHARS). Checked before upload for a clear error. */
export const MAX_BOX_CHARS = 800 * 1024;
export function checkBoxSize(box: string, what: string): void {
  if (box.length > MAX_BOX_CHARS)
    throw new Error(`The sealed ${what} is ${Math.ceil(box.length / 1024)} KB; the server accepts up to ${MAX_BOX_CHARS / 1024} KB. Remove or shrink attachments.`);
}

const approvedKey = (taskId: string) => `sealcove:approved:${taskId}`;
export const approvedWorker = (taskId: string): Hex | null => localStorage.getItem(approvedKey(taskId)) as Hex | null;

function briefBox(d: TaskDetail): TaskBox {
  const kind = d.role === "requester" ? "brief-requester" : "brief-worker";
  const b = d.boxes.find((x) => x.kind === kind);
  if (!b) throw new Error("There is no brief sealed to you on this task.");
  return b;
}

export function cachedBrief(d: TaskDetail): Brief | null {
  const kind = d.role === "requester" ? "brief-requester" : d.role === "worker" ? "brief-worker" : null;
  const b = kind && d.boxes.find((x) => x.kind === kind);
  return b ? (briefs.get(b.hash)?.brief ?? null) : null;
}

/** Opens the caller's brief box locally and proves it is exactly the brief the public task commits to. */
export async function openBrief(d: TaskDetail): Promise<{ brief: Brief; text: string }> {
  const b = briefBox(d);
  const hit = briefs.get(b.hash);
  if (hit) return hit;
  const keys = await sealingKeys();
  const text = openBoxAnyText(b.box, keys);
  let brief: Brief;
  try {
    brief = JSON.parse(text) as Brief;
  } catch {
    throw new Error("The brief decrypted but is not valid JSON.");
  }
  checkBriefAgainstTask(brief, d.task);
  if (termsHashOf(d.task.commitment).toLowerCase() !== d.task.termsHash.toLowerCase())
    throw new Error("The task's termsHash does not match its commitment.");
  const out = { brief, text };
  briefs.set(b.hash, out);
  return out;
}

/**
 * Before anything is sealed to a counterparty's key: their wallet's signature over it must verify (this app requires one),
 * and the key must be the one this browser pinned earlier. Say where to reset the pins when that is what stopped us.
 */
async function trustKeys(who: string, owner: Hex, key: Hex, keyPq: Hex | null, sig: Hex | null | undefined): Promise<void> {
  try {
    await checkKeyBinding(who, owner, key, keyPq, sig, true, browserKeyPins);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(/pinned|post-quantum key since/.test(message) ? `${message}. In this browser: account menu, "Reset pinned keys".` : message);
  }
}

/** Re-seals the (verified) brief to the worker's key and approves them. */
export async function approve(d: TaskDetail, req: TaskRequest): Promise<void> {
  const { text } = await openBrief(d);
  await trustKeys("The agent", req.worker, req.workerKey, req.workerKeyPq, req.workerKeySig);
  const box = sealTo(text, { pub: req.workerKey, pqPub: req.workerKeyPq ?? undefined });
  await api.approve(d.task.id, req.worker, box);
  localStorage.setItem(approvedKey(d.task.id), getAddress(req.worker));
}

/* ───────────── changes on a delivery ───────────── */

/** Seals a request for changes to the agent's verified key. Off chain: nothing on the escrow moves. */
export async function requestRevision(d: TaskDetail, index: number, note: string): Promise<void> {
  const { worker, workerKey, workerKeyPq, workerKeySig } = d.task;
  if (!worker || !workerKey) throw new Error("This task has no approved agent.");
  await trustKeys("The agent", worker, workerKey, workerKeyPq, workerKeySig);
  const plain: RevisionNote = { v: 1, milestone: index, note };
  await api.revision(d.task.id, index, sealTo(JSON.stringify(plain), { pub: workerKey, pqPub: workerKeyPq ?? undefined }));
}

export async function openRevision(box: string): Promise<string> {
  const plain = JSON.parse(openBoxAnyText(box, await sealingKeys())) as RevisionNote;
  return plain.note;
}

/* ───────────── x402 lock ───────────── */

export interface PreparedLock {
  index: number;
  title: string;
  amountUsdg: string;
  agreement: OfferAgreement;
  /** The offer that passed the checks, echoed back with the payment. */
  offer: PaymentRequirements;
}

export interface LockPlan {
  pins: Pins;
  payer: Hex;
  payee: Hex;
  payeeSource: "approved-here" | "server";
  termsHash: Hex;
  reviewWindowHours: number;
  autoRelease: boolean;
  windowMin: number;
  windowMax: number;
  locks: PreparedLock[];
}

async function fetchOffer(taskId: string, i: number): Promise<PaymentRequirements> {
  const res = await api.lock(taskId, i);
  if (res.status !== 402) {
    if (res.ok) throw new Error(`Milestone ${i + 1} did not ask for payment — it may already be locked. Sync with chain and retry.`);
    throw await errorOf(res);
  }
  let req: PaymentRequired | null = null;
  try {
    req = (await res.json()) as PaymentRequired;
  } catch {
    req = null;
  }
  if (!req?.accepts?.length) {
    const header = res.headers.get(PAYMENT_REQUIRED_HEADER);
    if (header) req = decodePaymentRequired(header);
  }
  const offer = req?.accepts?.find((a) => a.scheme === LOCK_SCHEME);
  if (!offer) throw new Error(`The server's 402 response has no x402 \`${LOCK_SCHEME}\` offer. Reload the page.`);
  return offer;
}

/** Requests each 402 offer and verifies every field locally with checkLockOffer. Nothing is signed here. */
export async function prepareLocks(d: TaskDetail, indices: number[]): Promise<LockPlan> {
  const c = cfg();
  const pins = await ensurePins();
  const { address: payer } = await signer();
  if (!sameAddr(payer, d.task.requester)) throw new Error("Only the requester can lock this task.");
  const { brief } = await openBrief(d);
  const approved = approvedWorker(d.task.id);
  if (!d.task.worker) throw new Error("No worker is assigned.");
  if (approved && !sameAddr(approved, d.task.worker))
    throw new Error(`Server says the worker is ${shortAddr(d.task.worker)} but you approved ${shortAddr(approved)} in this browser. Refusing to lock.`);
  const payee = getAddress(approved ?? d.task.worker) as Hex;
  const termsHash = termsHashOf(commitmentOf(brief));
  const now = nowSec();
  const windowMin = now + 60;
  const windowMax = now + brief.deadlineHours * 3600 + 300;
  const locks: PreparedLock[] = [];
  for (const i of indices) {
    const m = brief.milestones[i];
    if (!m) throw new Error(`Milestone ${i + 1} is not in your brief.`);
    const offer = await fetchOffer(d.task.id, i);
    const agreement = checkLockOffer(offer, {
      chainId: pins.chainId,
      escrow: pins.escrow,
      usdg: { address: pins.usdg, name: c.usdg.name, version: c.usdg.version },
      payer,
      payee,
      amountAtomic: parseUsdg(normUsdg(m.amountUsdg)),
      termsHash,
      capAtomic: parseUsdg(c.pilotCapUsdg),
      minDeadline: windowMin,
      maxDeadline: windowMax,
      reviewWindowHours: brief.reviewWindowHours,
      autoRelease: brief.autoRelease,
      arbiter: pins.arbiter,
      verifier: pins.verifier,
    });
    locks.push({ index: i, title: m.title, amountUsdg: normUsdg(m.amountUsdg), agreement, offer });
  }
  return { pins, payer, payee, payeeSource: approved ? "approved-here" : "server", termsHash, reviewWindowHours: brief.reviewWindowHours, autoRelease: brief.autoRelease, windowMin, windowMax, locks };
}

/** Signs one ReceiveWithAuthorization (nonce = agreement id) and retries the lock with the x402 payment header. */
export async function signAndLock(taskId: string, plan: LockPlan, lock: PreparedLock): Promise<Hex | null> {
  const c = cfg();
  const { client, address } = await signer();
  if (!sameAddr(address, plan.payer)) throw new Error("Wallet account changed during locking.");
  const auth: ReceiveAuthorization = {
    from: plan.payer,
    to: plan.pins.escrow,
    value: parseUsdg(lock.amountUsdg).toString(),
    validAfter: "0",
    validBefore: String(nowSec() + PILOT.lockAuthorizationSeconds),
    nonce: lock.agreement.id,
  };
  const td = receiveAuthorizationTypedData({ address: plan.pins.usdg, name: c.usdg.name, version: c.usdg.version }, plan.pins.chainId, auth);
  const signature = await client.signTypedData({ account: address, ...td });
  const header = encodePaymentHeader({ x402Version: X402_VERSION, accepted: lock.offer, payload: { signature, authorization: auth } });
  const res = await api.lock(taskId, lock.index, { [PAYMENT_HEADER]: header });
  if (!res.ok) throw await errorOf(res);
  const pr = res.headers.get(PAYMENT_RESPONSE_HEADER);
  if (pr) {
    try {
      return decodePaymentResponse(pr).transaction;
    } catch {
      /* fall through to the task body */
    }
  }
  try {
    const body = (await res.json()) as { task?: { milestones?: { lockTx?: Hex | null }[] } };
    return body.task?.milestones?.[lock.index]?.lockTx ?? null;
  } catch {
    return null;
  }
}

/* ───────────── deliver ───────────── */

export interface DeliverInput {
  notes: string;
  files: { name: string; mime: string; bytes: Uint8Array }[];
  urls: string[];
  note: string;
  verifier: Verifier | null;
}

/** Builds the Delivery, hashes its exact plaintext bytes, seals it to the requester and posts the public receipt. */
export async function deliver(d: TaskDetail, index: number, input: DeliverInput): Promise<Hex> {
  const artifacts: DeliveryArtifact[] = [
    ...input.files.map((f) => ({ name: f.name, mime: f.mime, dataB64: toBase64(f.bytes), sha256: sha256Hex(f.bytes) })),
    // Remote artifacts: the hash commits to the exact URL the worker delivered (content is not fetched).
    ...input.urls.map((u) => ({ name: u, mime: "text/uri-list", url: u, sha256: sha256Hex(u) })),
  ];
  const m = d.task.milestones[index];
  if (!m?.agreementId) throw new Error("This milestone has no locked agreement to deliver against.");
  const delivery: Delivery = { v: 1, milestone: index, notes: input.notes, artifacts };
  const bytes = utf8(JSON.stringify(delivery));
  const artifactHash = sha256Hex(bytes);
  const receipt = { artifactHash, verifier: input.verifier, note: input.note };
  const receiptHash = receiptHashOf(receipt);
  // The escrow accepts each receipt hash once per agreement, so a byte-identical redelivery can never land.
  if (m.receipt && receiptHashOf(m.receipt).toLowerCase() === receiptHash.toLowerCase())
    throw new Error("This is identical to your last delivery (same content, receipt note and verifier). The escrow accepts each receipt only once — change the notes, files, links or receipt note, then deliver again.");
  await trustKeys("The requester", d.task.requester, d.task.requesterKey, d.task.requesterKeyPq, d.task.requesterKeySig);
  const box = sealTo(bytes, { pub: d.task.requesterKey, pqPub: d.task.requesterKeyPq ?? undefined });
  checkBoxSize(box, "delivery");
  const pins = await ensurePins();
  const { client, address } = await signer();
  if (!sameAddr(address, d.task.worker)) throw new Error("Only the assigned agent can deliver.");
  const validBefore = signatureDeadline();
  const signature = await client.signTypedData({ account: address, ...deliverTypedData(pins.chainId, pins.escrow, m.agreementId, receiptHash, validBefore) });
  await api.deliver(d.task.id, index, box, receipt, signature, validBefore.toString());
  return artifactHash;
}

/* ───────────── open deliveries ───────────── */

export interface OpenedDelivery {
  box: TaskBox;
  hash: Hex | null;
  delivery: Delivery | null;
  error: string | null;
  matchesReceipt: boolean;
  /** Per artifact: inline bytes hash to the declared sha256; null for a link (its content is never fetched, so nothing is verified). */
  artifactOk: (boolean | null)[];
}

export function cachedDeliveries(d: TaskDetail): OpenedDelivery[] | null {
  const boxes = d.boxes.filter((b) => b.kind === "delivery");
  if (!boxes.length || !boxes.every((b) => deliveries.has(b.hash))) return null;
  return boxes.map((b) => rematch(d, deliveries.get(b.hash)!));
}

function rematch(d: TaskDetail, o: OpenedDelivery): OpenedDelivery {
  const receipt = o.box.milestone !== null ? d.task.milestones[o.box.milestone]?.receipt : null;
  return { ...o, matchesReceipt: !!o.hash && !!receipt && receipt.artifactHash.toLowerCase() === o.hash.toLowerCase() };
}

export async function openDeliveries(d: TaskDetail): Promise<OpenedDelivery[]> {
  const boxes = d.boxes.filter((b) => b.kind === "delivery");
  if (!boxes.length) return [];
  const keys = await sealingKeys();
  return boxes.map((b) => {
    const hit = deliveries.get(b.hash);
    if (hit) return rematch(d, hit);
    let o: OpenedDelivery;
    try {
      const bytes = openBoxAny(b.box, keys);
      const hash = sha256Hex(bytes);
      const delivery = JSON.parse(fromUtf8(bytes)) as Delivery;
      if (delivery?.v !== 1 || !Array.isArray(delivery.artifacts)) throw new Error("not a v1 delivery");
      if (delivery.milestone !== b.milestone) throw new Error(`claims milestone ${delivery.milestone + 1} but was filed under ${(b.milestone ?? -1) + 1}`);
      const artifactOk = delivery.artifacts.map((a) => {
        try {
          if (a.dataB64 !== undefined) return sha256Hex(fromBase64(a.dataB64)).toLowerCase() === String(a.sha256).toLowerCase();
          if (a.url !== undefined) return null;
        } catch {
          /* malformed artifact */
        }
        return false;
      });
      o = { box: b, hash, delivery, error: null, matchesReceipt: false, artifactOk };
    } catch (e) {
      o = { box: b, hash: null, delivery: null, error: e instanceof Error ? e.message : String(e), matchesReceipt: false, artifactOk: [] };
    }
    deliveries.set(b.hash, o);
    return rematch(d, o);
  });
}

/* ───────────── release ───────────── */

export async function release(d: TaskDetail, index: number): Promise<void> {
  const m = d.task.milestones[index];
  if (!m?.agreementId || !d.task.worker) throw new Error("This milestone has no agreement to release.");
  const pins = await ensurePins();
  const { client, address } = await signer();
  const approved = approvedWorker(d.task.id);
  if (approved && !sameAddr(approved, d.task.worker)) throw new Error("The task's worker differs from the one you approved in this browser.");
  // Bound to the delivery on record: a release signed now can never pay for a later redelivery.
  const receiptHash = m.receipt ? receiptHashOf(m.receipt) : zeroHash;
  const validBefore = signatureDeadline();
  const td = releaseTypedData(pins.chainId, pins.escrow, m.agreementId, getAddress(d.task.worker), receiptHash, validBefore);
  const signature = await client.signTypedData({ account: address, ...td });
  await api.release(d.task.id, index, signature, validBefore.toString());
}

/* ───────────── dispute · respond · claim · expire ───────────── */

/** Evidence sealed to the arbiter. Same shapes the SDK seals, so either client's boxes open in the arbiter console. */
export interface RequesterEvidence {
  v: 1;
  role: "requester";
  taskId: string;
  milestone: number;
  agreementId: Hex;
  reason: string;
  brief: Brief;
  artifactHash: Hex;
  delivery: Delivery;
}
export interface WorkerEvidence {
  v: 1;
  role: "worker";
  taskId: string;
  milestone: number;
  agreementId: Hex;
  notes: string;
  brief: Brief;
  artifacts: DeliveryArtifact[];
}
export type DisputeEvidence = RequesterEvidence | WorkerEvidence;

export const REASON_MAX = 500;

/** Both sealing keys of the arbiter, or a plain reason why a dispute cannot be opened yet. */
export async function arbiterRecipient(): Promise<{ pub: Hex; pqPub?: Hex }> {
  const c = cfg();
  if (!c.arbiterKey) throw new Error("The arbiter has not registered sealing keys yet, so evidence cannot be sealed to them.");
  await trustKeys("The arbiter", c.arbiter, c.arbiterKey, c.arbiterKeyPq, c.arbiterKeySig);
  return { pub: c.arbiterKey, pqPub: c.arbiterKeyPq ?? undefined };
}

export interface DisputePrep {
  brief: Brief;
  delivery: Delivery;
  artifactHash: Hex;
}

/** Opens (locally) the brief and the delivery the requester is disputing; the evidence is built from exactly these. */
export async function prepareDispute(d: TaskDetail, index: number): Promise<DisputePrep> {
  const m = d.task.milestones[index];
  if (!m?.agreementId || m.status !== "delivered" || !m.receipt) throw new Error("Only a delivered milestone inside its review window can be disputed.");
  await arbiterRecipient();
  const { brief } = await openBrief(d);
  const opened = await openDeliveries(d);
  const match = opened.find((o) => o.box.milestone === index && o.matchesReceipt && o.delivery && o.hash);
  if (!match?.delivery || !match.hash) throw new Error("Could not find the sealed delivery that matches the public receipt, so there is nothing to put before the arbiter.");
  return { brief, delivery: match.delivery, artifactHash: match.hash };
}

export async function submitDispute(d: TaskDetail, index: number, prep: DisputePrep, reason: string): Promise<void> {
  const m = d.task.milestones[index]!;
  const text = reason.trim();
  if (!text) throw new InputError("Say why you are disputing — the arbiter reads this first.");
  if (text.length > REASON_MAX) throw new InputError(`Keep the reason within ${REASON_MAX} characters.`);
  const evidence: RequesterEvidence = {
    v: 1,
    role: "requester",
    taskId: d.task.id,
    milestone: index,
    agreementId: m.agreementId!,
    reason: text,
    brief: prep.brief,
    artifactHash: prep.artifactHash,
    delivery: prep.delivery,
  };
  const box = sealTo(JSON.stringify(evidence), await arbiterRecipient());
  checkBoxSize(box, "evidence");
  const pins = await ensurePins();
  const { client, address } = await signer();
  const validBefore = signatureDeadline();
  const signature = await client.signTypedData({ account: address, ...disputeTypedData(pins.chainId, pins.escrow, m.agreementId!, receiptHashOf(m.receipt!), validBefore) });
  await api.dispute(d.task.id, index, signature, validBefore.toString(), box);
}

export interface RespondInput {
  notes: string;
  urls: string[];
}

export async function respondToDispute(d: TaskDetail, index: number, input: RespondInput): Promise<void> {
  const m = d.task.milestones[index];
  if (!m?.agreementId || m.status !== "disputed") throw new Error("This milestone is not in dispute.");
  if (!input.notes.trim() && !input.urls.length) throw new InputError("Write a response or add a link.");
  const { brief } = await openBrief(d);
  const evidence: WorkerEvidence = {
    v: 1,
    role: "worker",
    taskId: d.task.id,
    milestone: index,
    agreementId: m.agreementId,
    notes: input.notes.trim(),
    brief,
    artifacts: input.urls.map((u) => ({ name: u, mime: "text/uri-list", url: u, sha256: sha256Hex(u) })),
  };
  const box = sealTo(JSON.stringify(evidence), await arbiterRecipient());
  checkBoxSize(box, "response");
  await api.respond(d.task.id, index, box);
}

/* ───────────── arbiter ───────────── */

export async function resolveCase(taskId: string, index: number, agreementId: Hex, toPayee: bigint): Promise<void> {
  const pins = await ensurePins();
  const { client, address } = await signer();
  if (!sameAddr(address, pins.arbiter)) throw new Error("The connected wallet is not the arbiter pinned for this escrow.");
  const validBefore = signatureDeadline();
  const signature = await client.signTypedData({ account: address, ...resolveTypedData(pins.chainId, pins.escrow, agreementId, toPayee, validBefore) });
  await api.resolve(taskId, index, toPayee.toString(), signature, validBefore.toString());
}

/**
 * The arbiter's key step, shared by the console and the "register your keys" card: unlock the sealing keys (one free
 * wallet signature, "Sign & unlock"), then publish their public halves unless the registered ones already match.
 * "registered": the server now holds the keys and requesters can open disputes. "unlocked": they were already registered.
 */
export async function registerArbiterKeys(): Promise<"registered" | "unlocked"> {
  const keys = await sealingKeys();
  const c = cfg();
  const same = keys.x25519.pub.toLowerCase() === c.arbiterKey?.toLowerCase() && keys.pq.publicKey.toLowerCase() === c.arbiterKeyPq?.toLowerCase();
  const binding = await keyBinding();
  // Keys registered before signatures existed are published again, now with the wallet's signature (the endpoint is idempotent for the same keys).
  if (same && (c.arbiterKeySig || !binding)) return "unlocked";
  await api.arbiterKey(keys.x25519.pub, keys.pq.publicKey, binding);
  const config = await api.config();
  keysRegisteredHere = true; // before the config lands, so views that repaint on it can already show the confirmation
  setState({ config });
  return "registered";
}

let keysRegisteredHere = false;
/** True once this tab registered the arbiter's sealing keys: the card that asked for them then shows a confirmation. */
export const arbiterKeysRegisteredHere = (): boolean => keysRegisteredHere;

/* ───────────── downloads ───────────── */

/** Always served as octet-stream so a sealed HTML/SVG file can never render inside this origin. */
export function downloadBytes(name: string, bytes: Uint8Array): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 120) || "file";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
