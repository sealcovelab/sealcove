import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { Hex } from "./bytes.ts";
import type { MilestoneStatus, TaskState } from "./types.ts";

/** Every event a webhook can subscribe to (the server's `availableEvents`). */
export const WEBHOOK_EVENT_TYPES = [
  "request.received",
  "task.approved",
  "milestone.locked",
  "milestone.delivered",
  "milestone.revision_requested",
  "milestone.released",
  "milestone.refunded",
  "milestone.disputed",
  "milestone.split",
  "milestone.review_ending",
  "milestone.claimable",
  "milestone.refundable",
  "milestone.ruling_due",
  "task.deadline_near",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

/** Header carrying the signature: `t=<unix>,v1=<hex>[,v1=<hex>]`. */
export const WEBHOOK_SIGNATURE_HEADER = "x-sealcove-signature";

/** Default for how far `t` may be from the receiver's clock, in either direction. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/** The milestone facts at the time the event was queued. Amounts are atomic-unit decimal strings; times are unix seconds. */
export interface WebhookMilestoneStatus {
  status: MilestoneStatus;
  amountAtomic: string;
  paidAtomic: string | null;
  agreementId: Hex | null;
  receiptHash: Hex | null;
  reviewEndsAt: number | null;
  /** Set while a dispute is open: when the arbiter's window closes. */
  rulingEndsAt: number | null;
  resolution: "arbiter" | "timeout" | null;
  txHash: Hex | null;
}

/**
 * The JSON body of a delivery. `webhook.test` (from `POST /api/webhook/test`) carries null in every field after `createdAt`.
 * Fields may be added without bumping `apiVersion`, so ignore the ones you do not know.
 */
export interface WebhookEvent {
  apiVersion: number;
  /** `evt_<n>`; the same value as the `x-sealcove-delivery` header. Deduplicate on it. */
  id: string;
  type: WebhookEventType | "webhook.test";
  createdAt: number;
  taskId: string | null;
  /** Milestone index, or null for task-level events. */
  milestone: number | null;
  /** The applicant's address for `request.received`; null otherwise. */
  counterparty: Hex | null;
  task: { summary: string; state: TaskState; deadlineAt: number | null } | null;
  milestoneStatus: WebhookMilestoneStatus | null;
  /** Link to the task in the app; null when the deployment has no public URL. */
  url: string | null;
}

/** One page of `GET /api/events`: the events (exactly what a webhook body carries) and the cursor to pass as `after` next time. */
export interface EventFeedPage {
  events: WebhookEvent[];
  /** The id of the last event returned, or the `after` you sent when nothing was new. Opaque: store and send it back as is. */
  next: string;
}

export interface VerifyWebhookInput {
  /** The `whsec_...` signing secret from `POST /api/webhook`. */
  secret: string;
  /** The request body exactly as received, before any JSON parsing. */
  rawBody: string | Uint8Array;
  /** The `x-sealcove-signature` header value; a missing header never verifies. */
  header: string | null | undefined;
  /** Receiver clock in unix seconds; defaults to the current time. */
  now?: number;
  /** Largest accepted |now - t| in seconds. Default 300. */
  toleranceSeconds?: number;
}

const HEX64 = /^[0-9a-fA-F]{64}$/;
const DIGITS = /^\d{1,15}$/;

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Compares without an early exit on the first differing byte. */
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function macOf(secret: string, t: string, rawBody: string | Uint8Array): Uint8Array {
  const body = typeof rawBody === "string" ? utf8ToBytes(rawBody) : rawBody;
  const prefix = utf8ToBytes(`${t}.`);
  const message = new Uint8Array(prefix.length + body.length);
  message.set(prefix);
  message.set(body, prefix.length);
  return hmac(sha256, utf8ToBytes(secret), message);
}

/**
 * Checks a webhook delivery: the timestamp is within tolerance and at least one `v1` entry is the HMAC-SHA256 of
 * `<t>.<rawBody>` under `secret`. During a secret rotation the header carries two `v1` entries (new and previous secret);
 * either matching is enough. Runs anywhere (no node:crypto) and never throws on a malformed header.
 */
export function verifyWebhookSignature(input: VerifyWebhookInput): boolean {
  const { secret, rawBody, header } = input;
  if (typeof header !== "string" || header === "" || secret === "") return false;
  let t: string | null = null;
  const candidates: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") {
      if (t !== null) return false; // two timestamps: ambiguous, so refuse rather than pick one
      t = value;
    } else if (key === "v1") {
      candidates.push(value);
    }
  }
  if (t === null || !DIGITS.test(t)) return false;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const tolerance = input.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS;
  if (!(Math.abs(now - Number(t)) <= tolerance)) return false;
  const valid = candidates.filter((c) => HEX64.test(c));
  if (valid.length === 0) return false;
  const expected = macOf(secret, t, rawBody);
  // Every entry is compared (no early return) so timing does not reveal which one matched.
  let ok = false;
  for (const c of valid) ok = equalBytes(hexBytes(c), expected) || ok;
  return ok;
}

/** Computes one `v1` value; exported for receivers that test their handler with locally signed deliveries. */
export function webhookSignature(secret: string, timestamp: number, rawBody: string | Uint8Array): string {
  return bytesToHex(macOf(secret, String(timestamp), rawBody));
}
