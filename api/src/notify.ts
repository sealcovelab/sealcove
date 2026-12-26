import { createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { ESCROW_LIMITS, type WebhookEvent } from "@sealcove/core";
import type { Address } from "viem";
import type { Database } from "bun:sqlite";
import { bad, conflict, notFound } from "./http.ts";
import type { Deps } from "./model.ts";
import { isSealed, openSecret, sealSecret } from "./secretbox.ts";

/**
 * Webhook notifications. A wallet registers one HTTPS URL; the server POSTs a small signed JSON event when something
 * happens to a task it is part of. Payloads carry ids and public facts only (never a brief, delivery, evidence or key),
 * so a leaked endpoint learns nothing the public task list does not already show.
 *
 * Events are not raised from the request handlers (money paths stay untouched). The sweeper calls `notifySweep`, which
 * reads the milestone / request / task rows into an outbox (`notify_events`, idempotent through a unique key) and then
 * delivers what is due. Events that report something that happened are queued only when newer than the registration, and
 * never older than LOOKBACK_SECONDS. Reminders (review_ending, claimable, refundable, ruling_due, deadline_near) are
 * different: they report a state that still needs someone to act, so they are queued for as long as that state holds.
 *
 * The outbox has a second channel, Telegram (telegram.ts): rows for a wallet with a linked chat are marked `telegram` and
 * sent from there, with their own retry state.
 */

export const EVENT_TYPES = [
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
export type EventType = (typeof EVENT_TYPES)[number] | "webhook.test";

/** Bumped when a field is removed or changes meaning; adding fields does not bump it. */
export const PAYLOAD_VERSION = 1;

const REVIEW_LEAD_MAX = 6 * 3600; // review_ending fires this long before the window closes (a quarter of a short window)
const DEADLINE_LEAD_MAX = 6 * 3600; // deadline_near, likewise
const RULING_LEAD = 86400; // ruling_due fires this long before the arbiter's ruling window closes
const SECRET_OVERLAP_SECONDS = 86400; // a rotated-out secret keeps signing next to the new one for this long
const LOOKBACK_SECONDS = 7 * 86400;
export const RETRY_DELAYS = [60, 300, 1800, 7200, 43200]; // seconds after attempt 1..5; the 6th failure gives up
export const MAX_ATTEMPTS = RETRY_DELAYS.length + 1;
const DEACTIVATE_AFTER_FAILED_EVENTS = 10;
const BATCH = 120;
const PER_ENDPOINT_PER_PASS = 10; // one wallet's backlog never starves the others
const STOP_AFTER_FAILURES_PER_PASS = 3; // a dead endpoint is not hammered within one pass
const SEND_TIMEOUT_MS = 6000;
const MAX_URL = 500;
const MAX_DELIVERIES_LIST = 200;
const FEED_IDLE_SECONDS = 30 * 86400; // a feed nobody reads for this long is dropped
const FEED_DEFAULT_LIMIT = 50;
const FEED_MAX_LIMIT = 100;
export const FEED_MAX_WAIT_SECONDS = 25;
const FEED_POLL_MS = 1000; // how often a waiting request looks at the database

export interface WebhookRow {
  address: string;
  url: string;
  secret: string;
  active: number;
  created_at: number;
  failures: number;
  last_ok_at: number | null;
  last_error: string | null;
  prev_secret: string | null;
  prev_secret_until: number | null;
  events: string | null;
  deactivated_at: number | null;
}

/** What a delivery attempt returns: an HTTP status, or an error text when nothing was sent / received. */
export type SendResult = { status: number } | { error: string };
export type Sender = (url: string, body: string, headers: Record<string, string>) => Promise<SendResult>;
export type Resolver = (host: string) => Promise<string[]>;

// ---- address safety (SSRF) ----

function ipv4Private(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = p as [number, number, number, number];
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)
  );
}

function ipv6Private(ip: string): boolean {
  const s = ip.toLowerCase();
  const mapped = /^(?:::ffff:|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) return ipv4Private(mapped[1]!);
  if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(s)) return true; // hex-form mapped v4: refuse rather than parse
  return (
    s === "::" || s === "::1" ||
    /^f[cd]/.test(s) || // fc00::/7 unique local
    /^fe[89ab]/.test(s) || // fe80::/10 link local
    /^ff/.test(s) || // multicast
    s.startsWith("64:ff9b:") || s.startsWith("2001:db8") || s.startsWith("100::")
  );
}

/** True for loopback, private, link-local, carrier-grade NAT, multicast, documentation and unparsable addresses. */
export function isPrivateIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return ipv4Private(ip);
  if (v === 6) return ipv6Private(ip);
  return true;
}

/** Syntax and literal-host checks for a webhook URL; the DNS answer is checked separately. Throws 400. */
export function parseWebhookUrl(raw: unknown): URL {
  if (typeof raw !== "string" || raw.length < 12 || raw.length > MAX_URL) throw bad(`url must be an https URL of at most ${MAX_URL} characters`);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw bad("url is not a valid URL");
  }
  if (u.protocol !== "https:") throw bad("url must use https");
  if (u.username || u.password) throw bad("url must not carry credentials");
  if (u.hash) throw bad("url must not carry a fragment");
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isPrivateIp(host)) throw bad("url points at a private or reserved address");
  } else if (!host.includes(".") || host === "localhost" || /\.(localhost|local|internal|lan|home|corp|intranet)$/.test(host)) {
    throw bad("url must name a public host");
  }
  if (u.port && !(Number(u.port) >= 1024 || u.port === "443")) throw bad("url port must be 443 or at least 1024");
  return u;
}

const defaultResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/** Resolves `host` and returns its addresses; throws when it does not resolve or any answer is private or reserved. */
async function vetHost(host: string, resolve: Resolver, isPrivate: (ip: string) => boolean = isPrivateIp): Promise<string[]> {
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare)) {
    if (isPrivate(bare)) throw new Error("private address");
    return [bare];
  }
  let ips: string[];
  try {
    ips = await resolve(bare);
  } catch {
    throw new Error("host did not resolve");
  }
  if (ips.length === 0 || ips.some(isPrivate)) throw new Error("host resolves to a private address");
  return ips;
}

async function assertPublicHost(host: string, resolve: Resolver): Promise<void> {
  await vetHost(host, resolve);
}

/**
 * The `lookup` the delivery socket connects through. It resolves, vets every answer and hands the socket only vetted
 * addresses, so the connection goes to exactly what was checked: a DNS record that changes between a separate check and
 * the connect (rebinding) cannot point the request at an internal host.
 */
export function pinnedLookup(resolve: Resolver, isPrivate: (ip: string) => boolean = isPrivateIp): LookupFunction {
  return (host, options, callback) => {
    vetHost(host, resolve, isPrivate).then(
      (ips) => {
        const all = ips.map((address) => ({ address, family: isIP(address) }));
        if (options.all) callback(null, all);
        else callback(null, all[0]!.address, all[0]!.family);
      },
      (err: Error) => callback(err, "", 0),
    );
  };
}

/** Seams for tests that talk to a TLS server on this machine. Production never passes them. */
export interface SenderOptions {
  /** Replaces the private-address policy (a test lets loopback through). */
  isPrivate?: (ip: string) => boolean;
  /** Extra trusted CA certificate (PEM), for a server with a self-signed certificate. */
  ca?: string;
}

/**
 * One POST over a fresh TLS connection (certificate and host name verified), to the address `pinnedLookup` vetted, with a
 * hard timeout, no redirects, and the response body thrown away.
 */
export function makeSender(resolve: Resolver = defaultResolver, options: SenderOptions = {}): Sender {
  const isPrivate = options.isPrivate ?? isPrivateIp;
  const pinned = pinnedLookup(resolve, isPrivate);
  return (url, body, headers) => {
    const { promise, resolve: done } = Promise.withResolvers<SendResult>();
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return Promise.resolve({ error: "invalid url" });
    }
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && isPrivate(host)) return Promise.resolve({ error: "private address" }); // literal IPs never reach `lookup`
    try {
      const req = httpsRequest(
        {
          hostname: host,
          port: u.port || 443,
          path: `${u.pathname}${u.search}`,
          method: "POST",
          agent: false,
          lookup: pinned,
          ca: options.ca,
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "user-agent": "SeaLCove-Webhook/1", ...headers },
        },
        (res) => {
          done({ status: res.statusCode ?? 0 });
          res.destroy();
        },
      );
      req.on("error", (err) => done({ error: err.message.slice(0, 200) || "send failed" }));
      req.end(body);
    } catch (err) {
      done({ error: err instanceof Error ? err.message.slice(0, 200) : "send failed" });
    }
    return promise;
  };
}

// ---- signing ----

/**
 * `t=<unix>,v1=<hex HMAC-SHA256 of "<unix>.<body>" with the webhook secret>`. While a rotated-out secret is still in its
 * overlap a second `v1=` follows, signed with it; a receiver accepts the request when any `v1` matches. Receivers should
 * reject an old `t`.
 */
export function signBody(secret: string, body: string, t: number, previous?: string | null): string {
  const v1 = (s: string) => createHmac("sha256", s).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${v1(secret)}${previous ? `,v1=${v1(previous)}` : ""}`;
}

// ---- registration ----

const newSecret = (): string => `whsec_${randomBytes(24).toString("hex")}`;

const loadWebhook = (d: Deps, me: string): WebhookRow | null => d.db.query<WebhookRow, [string]>("SELECT * FROM webhooks WHERE address = ?").get(me);

/** The events this webhook subscribed to: all of them unless it narrowed the list. */
function subscribed(w: WebhookRow): readonly string[] {
  return w.events === null ? EVENT_TYPES : JSON.parse(w.events);
}

/** `null` means every event; a list is stored in the canonical order. */
function parseEvents(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const known: readonly string[] = EVENT_TYPES;
  if (!Array.isArray(v) || v.length === 0 || v.length > EVENT_TYPES.length || v.some((x) => typeof x !== "string" || !known.includes(x))) {
    throw bad(`events must be a non-empty list of: ${EVENT_TYPES.join(", ")}`);
  }
  const picked = EVENT_TYPES.filter((t) => v.includes(t));
  return picked.length === EVENT_TYPES.length ? null : JSON.stringify(picked);
}

const overlapUntil = (w: WebhookRow, now: number): number | null => (w.prev_secret !== null && w.prev_secret_until !== null && w.prev_secret_until > now ? w.prev_secret_until : null);

export function getWebhook(d: Deps, me: Address): Record<string, unknown> {
  const w = loadWebhook(d, me);
  if (!w) return { url: null, availableEvents: EVENT_TYPES };
  return {
    url: w.url,
    active: w.active === 1,
    createdAt: w.created_at,
    failures: w.failures,
    lastOkAt: w.last_ok_at,
    lastError: w.last_error,
    deactivatedAt: w.deactivated_at,
    previousSecretValidUntil: overlapUntil(w, d.now()),
    events: subscribed(w),
    availableEvents: EVENT_TYPES,
  };
}

/**
 * Registers an endpoint. A new URL starts fresh: its history begins now and nothing queued for the old one is sent. The
 * same URL again is a rotation (and switches a dead endpoint back on): the history and the queue stay, and the old
 * secret keeps signing next to the new one for SECRET_OVERLAP_SECONDS, so the receiver can switch without dropping events.
 */
export async function setWebhook(d: Deps, me: Address, body: Record<string, unknown>, resolve: Resolver = defaultResolver): Promise<Record<string, unknown>> {
  const u = parseWebhookUrl(body.url);
  try {
    await assertPublicHost(u.hostname, resolve);
  } catch (err) {
    throw bad(`url host is not reachable on the public internet (${err instanceof Error ? err.message : "check failed"})`);
  }
  const existing = loadWebhook(d, me);
  const url = u.toString();
  const rotation = existing !== null && existing.url === url;
  const events = body.events === undefined ? (rotation ? existing.events : null) : parseEvents(body.events);
  const secret = newSecret();
  const sealed = sealSecret(d.webhookKey, secret, me);
  const now = d.now();
  if (rotation) {
    d.db
      .query(
        `UPDATE webhooks SET secret = ?2, prev_secret = ?3, prev_secret_until = ?4, events = ?5,
           active = 1, failures = 0, last_error = NULL, deactivated_at = NULL WHERE address = ?1`,
      )
      .run(me, sealed, existing.secret, now + SECRET_OVERLAP_SECONDS, events); // existing.secret is already sealed
  } else {
    d.db
      .query(
        `INSERT INTO webhooks (address, url, secret, active, created_at, failures, events)
         VALUES (?1, ?2, ?3, 1, ?4, 0, ?5)
         ON CONFLICT(address) DO UPDATE SET url = ?2, secret = ?3, active = 1, created_at = ?4, failures = 0, last_error = NULL,
           prev_secret = NULL, prev_secret_until = NULL, events = ?5, deactivated_at = NULL`,
      )
      .run(me, url, sealed, now, events);
    // Events from before this registration are never sent to the new endpoint.
    detachWebhookRows(d, me, true);
  }
  return {
    url,
    secret,
    secretShownOnce: true,
    previousSecretValidUntil: rotation ? now + SECRET_OVERLAP_SECONDS : null,
    signature: "x-sealcove-signature: t=<unix>,v1=<hmac-sha256 hex of '<t>.<body>'>[,v1=<same, signed with the previous secret during a rotation>]",
    events: events === null ? EVENT_TYPES : JSON.parse(events),
    availableEvents: EVENT_TYPES,
  };
}

/**
 * Takes the caller's queued rows away from the webhook sender: a wallet that also reads the feed or has Telegram linked
 * keeps them as rows of those, any other wallet's are deleted. `pendingOnly` leaves what was delivered alone.
 */
function detachWebhookRows(d: Deps, me: string, pendingOnly: boolean): void {
  const scope = pendingOnly ? "AND delivered_at IS NULL" : "";
  d.db
    .query(
      `DELETE FROM notify_events WHERE address = ?1 ${scope}
         AND NOT EXISTS (SELECT 1 FROM event_feeds WHERE address = ?1) AND NOT EXISTS (SELECT 1 FROM telegram_links WHERE address = ?1)`,
    )
    .run(me);
  d.db.query(`UPDATE notify_events SET webhook = 0 WHERE address = ?1 ${scope}`).run(me);
}

export function deleteWebhook(d: Deps, me: Address): Record<string, unknown> {
  detachWebhookRows(d, me, false);
  const r = d.db.query("DELETE FROM webhooks WHERE address = ?").run(me);
  return { ok: true, removed: r.changes > 0 };
}

export interface EventRow {
  id: number;
  address: string;
  type: string;
  task_id: string;
  idx: number;
  ref: string;
  occurred_at: number;
  attempts: number;
}

interface MilestoneFacts {
  amount_atomic: number;
  status: string;
  paid_atomic: number | null;
  agreement_id: string | null;
  receipt_hash: string | null;
  review_ends_at: number | null;
  disputed_at: number | null;
  resolution_how: string | null;
  lock_tx: string | null;
  deliver_tx: string | null;
  dispute_tx: string | null;
  claim_tx: string | null;
  release_tx: string | null;
  refund_tx: string | null;
  resolve_tx: string | null;
}

/** The transaction an event is about, when it has one. */
function txFor(type: string, m: MilestoneFacts): string | null {
  switch (type) {
    case "milestone.locked":
      return m.lock_tx;
    case "milestone.delivered":
    case "milestone.review_ending":
    case "milestone.claimable":
      return m.deliver_tx;
    case "milestone.released":
      return m.release_tx ?? m.claim_tx ?? m.resolve_tx;
    case "milestone.refunded":
      return m.refund_tx ?? m.resolve_tx;
    case "milestone.disputed":
    case "milestone.ruling_due":
      return m.dispute_tx;
    case "milestone.split":
      return m.resolve_tx;
    default:
      return null;
  }
}

/** The event as a webhook body and a feed entry carry it (a Telegram message is written from it): one shape, built here only. */
export function envelope(d: Deps, e: EventRow) {
  const task = d.db
    .query<{ summary: string; state: string; deadline_at: number | null }, [string]>("SELECT summary, state, deadline_at FROM tasks WHERE id = ?")
    .get(e.task_id);
  const m =
    e.idx >= 0
      ? d.db
          .query<MilestoneFacts, [string, number]>(
            `SELECT amount_atomic, status, paid_atomic, agreement_id, receipt_hash, review_ends_at, disputed_at, resolution_how,
                    lock_tx, deliver_tx, dispute_tx, claim_tx, release_tx, refund_tx, resolve_tx
             FROM milestones WHERE task_id = ? AND idx = ?`,
          )
          .get(e.task_id, e.idx)
      : null;
  const base = d.config.publicUrl ?? "";
  return {
    apiVersion: PAYLOAD_VERSION,
    id: `evt_${e.id}`,
    type: e.type,
    createdAt: e.occurred_at,
    taskId: e.task_id,
    milestone: e.idx >= 0 ? e.idx : null,
    counterparty: e.type === "request.received" ? e.ref : null,
    task: task ? { summary: task.summary, state: task.state, deadlineAt: task.deadline_at } : null,
    milestoneStatus: m
      ? {
          status: m.status,
          amountAtomic: String(m.amount_atomic),
          paidAtomic: m.paid_atomic === null ? null : String(m.paid_atomic),
          agreementId: m.agreement_id,
          receiptHash: m.receipt_hash,
          reviewEndsAt: m.review_ends_at,
          rulingEndsAt: m.status === "disputed" && m.disputed_at !== null ? m.disputed_at + ESCROW_LIMITS.arbiterTimeoutSeconds : null,
          resolution: m.resolution_how,
          txHash: txFor(e.type, m),
        }
      : null,
    url: base ? `${base}/app/#/task/${e.task_id}` : null,
  };
}

async function post(d: Deps, w: WebhookRow, type: string, id: string, body: string, send: Sender, attempt: number): Promise<SendResult> {
  const t = d.now();
  let signature: string;
  try {
    const previous = overlapUntil(w, t) === null ? null : openSecret(d.webhookKey, w.prev_secret!, w.address);
    signature = signBody(openSecret(d.webhookKey, w.secret, w.address), body, t, previous);
  } catch {
    return { error: "the stored signing secret cannot be opened (the webhook key changed?): register the webhook again" };
  }
  return send(w.url, body, {
    "x-sealcove-event": type,
    "x-sealcove-delivery": id,
    "x-sealcove-attempt": String(attempt),
    "x-sealcove-signature": signature,
  });
}

/**
 * Seals every secret that an earlier version stored in the clear. Idempotent: run at start. Returns how many rows changed.
 */
export function sealLegacySecrets(db: Database, key: Uint8Array): number {
  const rows = db.query<{ address: string; secret: string; prev_secret: string | null }, []>("SELECT address, secret, prev_secret FROM webhooks").all();
  let n = 0;
  for (const r of rows) {
    if (isSealed(r.secret) && (r.prev_secret === null || isSealed(r.prev_secret))) continue;
    db.query("UPDATE webhooks SET secret = ?2, prev_secret = ?3 WHERE address = ?1").run(
      r.address,
      isSealed(r.secret) ? r.secret : sealSecret(key, r.secret, r.address),
      r.prev_secret === null || isSealed(r.prev_secret) ? r.prev_secret : sealSecret(key, r.prev_secret, r.address),
    );
    n++;
  }
  return n;
}

/**
 * Re-seals every webhook secret under `newKey`, in one transaction: a secret that does not open with `oldKey` aborts the
 * whole rotation and leaves every row as it was. Secrets still in the clear are sealed too. Returns the rows rewritten.
 */
export function rotateWebhookKey(db: Database, oldKey: Uint8Array, newKey: Uint8Array): number {
  const rows = db.query<{ address: string; secret: string; prev_secret: string | null }, []>("SELECT address, secret, prev_secret FROM webhooks").all();
  const reseal = (stored: string, address: string): string => sealSecret(newKey, isSealed(stored) ? openSecret(oldKey, stored, address) : stored, address);
  db.transaction(() => {
    for (const r of rows) {
      db.query("UPDATE webhooks SET secret = ?2, prev_secret = ?3 WHERE address = ?1").run(r.address, reseal(r.secret, r.address), r.prev_secret === null ? null : reseal(r.prev_secret, r.address));
    }
  })();
  return rows.length;
}

/** Sends a signed `webhook.test` right away and reports what the endpoint answered. Not stored. */
export async function testWebhook(d: Deps, me: Address, send: Sender): Promise<Record<string, unknown>> {
  const w = loadWebhook(d, me);
  if (!w) throw notFound("no webhook is registered for this wallet");
  const id = `evt_test_${randomBytes(6).toString("hex")}`;
  const body = JSON.stringify({ apiVersion: PAYLOAD_VERSION, id, type: "webhook.test", createdAt: d.now(), taskId: null, milestone: null, counterparty: null, task: null, milestoneStatus: null, url: null });
  const r = await post(d, w, "webhook.test", id, body, send, 1);
  const ok = "status" in r && r.status >= 200 && r.status < 300;
  const err = "error" in r ? r.error : ok ? null : `endpoint answered ${"status" in r ? r.status : "?"}`;
  d.db.query("UPDATE webhooks SET last_ok_at = CASE WHEN ?2 = 1 THEN ?3 ELSE last_ok_at END, last_error = ?4 WHERE address = ?1").run(me, ok ? 1 : 0, d.now(), err);
  return { ok, status: "status" in r ? r.status : null, error: err };
}

// ---- outbox: read the rows into events ----

const INSERT_EVENT = "INSERT INTO notify_events (address, type, task_id, idx, ref, occurred_at, next_at, webhook, telegram)";
/**
 * Every row is queued once (the unique key); when another channel also wants a row, it is added to the row: the webhook
 * sender takes the rows marked `webhook`, the Telegram sender those marked `telegram`, the feed reads them all.
 */
const QUEUED_ONCE = `ON CONFLICT (address, type, task_id, idx, ref) DO UPDATE SET webhook = MAX(webhook, excluded.webhook), telegram = MAX(telegram, excluded.telegram)
  WHERE webhook < excluded.webhook OR telegram < excluded.telegram`;
/**
 * Who events are queued for (alias `w`): each active webhook (`hook` 1, its registration time and event choice), each
 * wallet on the feed (every event type, from its first call) and each wallet with a Telegram chat (`tg` 1, every event
 * type, from the link). A wallet with several appears once for each.
 */
const RECIPIENTS = `(SELECT address, created_at, events, 1 AS hook, 0 AS tg FROM webhooks WHERE active = 1
  UNION ALL SELECT address, created_at, NULL, 0, 0 FROM event_feeds
  UNION ALL SELECT address, created_at, NULL, 0, 1 FROM telegram_links)`;
/** Matches the recipient (alias `w`) only when it subscribed to this event type. */
const subscribes = (type: EventType): string => `(w.events IS NULL OR instr(w.events, '"${type}"') > 0)`;
/** When review_ending fires for a delivered milestone: REVIEW_LEAD_MAX before the window closes, a quarter of a short one. */
const REVIEW_ENDING_AT = `(m.review_ends_at - MIN(${REVIEW_LEAD_MAX}, (m.review_ends_at - m.delivered_at) / 4))`;
const RULING_ENDS_AT = `(m.disputed_at + ${ESCROW_LIMITS.arbiterTimeoutSeconds})`;

/**
 * Queues events for every registered wallet. Facts that happened (a request, a lock, a delivery, a payout...) are queued
 * when newer than the registration. Reminders about a state that still needs someone to act are queued while it holds.
 * Safe to run on every sweep: the outbox's unique key makes it idempotent.
 */
export function queueEvents(d: Deps): number {
  const now = d.now();
  const since = now - LOOKBACK_SECONDS;
  const run = (sql: string, ...params: number[]): number => d.db.query(`${sql} ${QUEUED_ONCE}`).run(...params).changes;
  let n = 0;

  // ---- things that happened (?1 = since) ----
  // A worker asked for a task: tell the requester.
  n += run(
    `${INSERT_EVENT}
     SELECT t.requester, 'request.received', r.task_id, -1, r.worker, r.created_at, r.created_at, w.hook, w.tg
     FROM requests r JOIN tasks t ON t.id = r.task_id JOIN ${RECIPIENTS} w ON w.address = t.requester
     WHERE r.created_at >= MAX(?1, w.created_at) AND ${subscribes("request.received")}`,
    since,
  );
  // The requester approved this worker.
  n += run(
    `${INSERT_EVENT}
     SELECT t.worker, 'task.approved', t.id, -1, t.worker, t.approved_at, t.approved_at, w.hook, w.tg
     FROM tasks t JOIN ${RECIPIENTS} w ON w.address = t.worker
     WHERE t.worker IS NOT NULL AND t.approved_at IS NOT NULL AND t.approved_at >= MAX(?1, w.created_at) AND ${subscribes("task.approved")}`,
    since,
  );
  // Funds locked: the worker can start.
  n += run(
    `${INSERT_EVENT}
     SELECT t.worker, 'milestone.locked', m.task_id, m.idx, COALESCE(m.agreement_id, ''), m.locked_at, m.locked_at, w.hook, w.tg
     FROM milestones m JOIN tasks t ON t.id = m.task_id JOIN ${RECIPIENTS} w ON w.address = t.worker
     WHERE t.worker IS NOT NULL AND m.locked_at IS NOT NULL AND m.locked_at >= MAX(?1, w.created_at) AND ${subscribes("milestone.locked")}`,
    since,
  );
  // A delivery arrived: tell the requester (one event per receipt, so a redelivery notifies again).
  n += run(
    `${INSERT_EVENT}
     SELECT t.requester, 'milestone.delivered', m.task_id, m.idx, COALESCE(m.receipt_hash, ''), m.delivered_at, m.delivered_at, w.hook, w.tg
     FROM milestones m JOIN tasks t ON t.id = m.task_id JOIN ${RECIPIENTS} w ON w.address = t.requester
     WHERE m.delivered_at IS NOT NULL AND m.delivered_at >= MAX(?1, w.created_at) AND ${subscribes("milestone.delivered")}`,
    since,
  );
  // The requester asked for changes: tell the worker.
  n += run(
    `${INSERT_EVENT}
     SELECT t.worker, 'milestone.revision_requested', r.task_id, r.idx, r.hash, r.created_at, r.created_at, w.hook, w.tg
     FROM revisions r JOIN tasks t ON t.id = r.task_id JOIN ${RECIPIENTS} w ON w.address = t.worker
     WHERE t.worker IS NOT NULL AND r.created_at >= MAX(?1, w.created_at) AND ${subscribes("milestone.revision_requested")}`,
    since,
  );
  // Paid in full: the worker.
  n += run(
    `${INSERT_EVENT}
     SELECT t.worker, 'milestone.released', m.task_id, m.idx, '', m.released_at, m.released_at, w.hook, w.tg
     FROM milestones m JOIN tasks t ON t.id = m.task_id JOIN ${RECIPIENTS} w ON w.address = t.worker
     WHERE t.worker IS NOT NULL AND m.status = 'released' AND m.released_at >= MAX(?1, w.created_at) AND ${subscribes("milestone.released")}`,
    since,
  );
  // Refunded, split or disputed concern both sides.
  for (const who of ["t.requester", "t.worker"]) {
    n += run(
      `${INSERT_EVENT}
       SELECT ${who}, 'milestone.refunded', m.task_id, m.idx, '', m.refunded_at, m.refunded_at, w.hook, w.tg
       FROM milestones m JOIN tasks t ON t.id = m.task_id JOIN ${RECIPIENTS} w ON w.address = ${who}
       WHERE ${who} IS NOT NULL AND m.status = 'refunded' AND m.refunded_at >= MAX(?1, w.created_at) AND ${subscribes("milestone.refunded")}`,
      since,
    );
    n += run(
      `${INSERT_EVENT}
       SELECT ${who}, 'milestone.split', m.task_id, m.idx, '', m.split_at, m.split_at, w.hook, w.tg
       FROM milestones m JOIN tasks t ON t.id = m.task_id JOIN ${RECIPIENTS} w ON w.address = ${who}
       WHERE ${who} IS NOT NULL AND m.status = 'split' AND m.split_at >= MAX(?1, w.created_at) AND ${subscribes("milestone.split")}`,
      since,
    );
    n += run(
      `${INSERT_EVENT}
       SELECT ${who}, 'milestone.disputed', m.task_id, m.idx, '', m.disputed_at, m.disputed_at, w.hook, w.tg
       FROM milestones m JOIN tasks t ON t.id = m.task_id JOIN ${RECIPIENTS} w ON w.address = ${who}
       WHERE ${who} IS NOT NULL AND m.disputed_at IS NOT NULL AND m.disputed_at >= MAX(?1, w.created_at) AND ${subscribes("milestone.disputed")}`,
      since,
    );
  }
  // A dispute opened: the arbiter hears through its own wallet's webhook.
  n += run(
    `${INSERT_EVENT}
     SELECT m.arbiter, 'milestone.disputed', m.task_id, m.idx, '', m.disputed_at, m.disputed_at, w.hook, w.tg
     FROM milestones m JOIN ${RECIPIENTS} w ON w.address = m.arbiter
     WHERE m.arbiter IS NOT NULL AND m.disputed_at IS NOT NULL AND m.disputed_at >= MAX(?1, w.created_at) AND ${subscribes("milestone.disputed")}`,
    since,
  );

  // ---- reminders: a state that still needs someone to act ----
  // The review window is about to close and the requester has not released or disputed (?1 = now).
  n += run(
    `${INSERT_EVENT}
     SELECT t.requester, 'milestone.review_ending', m.task_id, m.idx, COALESCE(m.receipt_hash, ''), ${REVIEW_ENDING_AT}, ${REVIEW_ENDING_AT}, w.hook, w.tg
     FROM milestones m JOIN tasks t ON t.id = m.task_id JOIN ${RECIPIENTS} w ON w.address = t.requester
     WHERE m.status = 'delivered' AND m.review_ends_at > ?1 AND ${REVIEW_ENDING_AT} <= ?1 AND ${subscribes("milestone.review_ending")}`,
    now,
  );
  // The review window closed on a delivered milestone: the worker can claim it (?1 = now, ?2 = since).
  n += run(
    `${INSERT_EVENT}
     SELECT t.worker, 'milestone.claimable', m.task_id, m.idx, COALESCE(m.receipt_hash, ''), m.review_ends_at, m.review_ends_at, w.hook, w.tg
     FROM milestones m JOIN tasks t ON t.id = m.task_id JOIN ${RECIPIENTS} w ON w.address = t.worker
     WHERE t.worker IS NOT NULL AND m.status = 'delivered' AND m.review_ends_at <= ?1 AND m.review_ends_at >= ?2 AND ${subscribes("milestone.claimable")}`,
    now,
    since,
  );
  // The deadline passed with funds locked and nothing delivered: the requester can refund (?1 = now, ?2 = since).
  n += run(
    `${INSERT_EVENT}
     SELECT t.requester, 'milestone.refundable', m.task_id, m.idx, '', t.deadline_at, t.deadline_at, w.hook, w.tg
     FROM milestones m JOIN tasks t ON t.id = m.task_id JOIN ${RECIPIENTS} w ON w.address = t.requester
     WHERE m.status = 'locked' AND t.deadline_at <= ?1 AND t.deadline_at >= ?2 AND ${subscribes("milestone.refundable")}`,
    now,
    since,
  );
  // The arbiter's ruling window closes within RULING_LEAD (after it only the default split is left) (?1 = now).
  n += run(
    `${INSERT_EVENT}
     SELECT m.arbiter, 'milestone.ruling_due', m.task_id, m.idx, '', ${RULING_ENDS_AT} - ${RULING_LEAD}, ${RULING_ENDS_AT} - ${RULING_LEAD}, w.hook, w.tg
     FROM milestones m JOIN ${RECIPIENTS} w ON w.address = m.arbiter
     WHERE m.status = 'disputed' AND m.arbiter IS NOT NULL AND ${RULING_ENDS_AT} > ?1 AND ${RULING_ENDS_AT} - ${RULING_LEAD} <= ?1 AND ${subscribes("milestone.ruling_due")}`,
    now,
  );
  // Funds are locked and the deadline is near: the worker (?1 = now). The lead is a quarter of the task's window, at most DEADLINE_LEAD_MAX.
  n += run(
    `${INSERT_EVENT}
     SELECT t.worker, 'task.deadline_near', t.id, -1, '', t.deadline_at - MIN(${DEADLINE_LEAD_MAX}, t.deadline_hours * 900), t.deadline_at - MIN(${DEADLINE_LEAD_MAX}, t.deadline_hours * 900), w.hook, w.tg
     FROM tasks t JOIN ${RECIPIENTS} w ON w.address = t.worker
     WHERE t.worker IS NOT NULL AND t.deadline_at > ?1 AND t.deadline_at - MIN(${DEADLINE_LEAD_MAX}, t.deadline_hours * 900) <= ?1
       AND EXISTS (SELECT 1 FROM milestones m WHERE m.task_id = t.id AND m.status = 'locked') AND ${subscribes("task.deadline_near")}`,
    now,
  );

  // Housekeeping: delivered or abandoned events are kept 30 days for the sender's own debugging, then dropped. A feed
  // nobody has read for 30 days is dropped with the feed-only rows it had; other rows the webhook does not send go after
  // 30 days (a linked Telegram chat keeps them that long, so a reminder is not queued, and sent, twice).
  d.db.query("DELETE FROM notify_events WHERE (delivered_at IS NOT NULL OR failed_at IS NOT NULL) AND occurred_at < ?").run(now - 30 * 86400);
  d.db.query("DELETE FROM event_feeds WHERE last_read_at < ?").run(now - FEED_IDLE_SECONDS);
  d.db
    .query(
      `DELETE FROM notify_events WHERE webhook = 0 AND (occurred_at < ?1
         OR (address NOT IN (SELECT address FROM event_feeds) AND address NOT IN (SELECT address FROM telegram_links)))`,
    )
    .run(now - 30 * 86400);
  return n;
}

/** One due event: build it, send it, record what came back. Returns whether the endpoint accepted it. */
async function deliverOne(d: Deps, send: Sender, e: EventRow, w: WebhookRow): Promise<boolean> {
  const payload = envelope(d, e);
  const { id } = payload;
  const body = JSON.stringify(payload);
  const attempts = e.attempts + 1;
  const r = await post(d, w, e.type, id, body, send, attempts);
  const status = "status" in r ? r.status : null;
  const at = d.now();
  if (status !== null && status >= 200 && status < 300) {
    d.db.query("UPDATE notify_events SET delivered_at = ?2, attempts = ?3, last_status = ?4, last_attempt_at = ?2, last_error = NULL WHERE id = ?1").run(e.id, at, attempts, status);
    d.db.query("UPDATE webhooks SET failures = 0, last_ok_at = ?2, last_error = NULL WHERE address = ?1").run(e.address, at);
    return true;
  }
  const err = "error" in r ? r.error : `endpoint answered ${status ?? "?"}`;
  if (attempts >= MAX_ATTEMPTS) {
    d.db.query("UPDATE notify_events SET failed_at = ?2, attempts = ?3, last_error = ?4, last_status = ?5, last_attempt_at = ?2 WHERE id = ?1").run(e.id, at, attempts, err, status);
    d.db.query("UPDATE webhooks SET failures = failures + 1, last_error = ?2 WHERE address = ?1").run(e.address, err);
    d.db.query("UPDATE webhooks SET active = 0, deactivated_at = ?3 WHERE address = ?1 AND active = 1 AND failures >= ?2").run(e.address, DEACTIVATE_AFTER_FAILED_EVENTS, at);
  } else {
    d.db
      .query("UPDATE notify_events SET attempts = ?2, next_at = ?3, last_error = ?4, last_status = ?5, last_attempt_at = ?6 WHERE id = ?1")
      .run(e.id, attempts, at + RETRY_DELAYS[attempts - 1]!, err, status, at);
    d.db.query("UPDATE webhooks SET last_error = ?2 WHERE address = ?1").run(e.address, err);
  }
  return false;
}

/**
 * Delivers due events; failures back off and give up after MAX_ATTEMPTS. Returns how many were delivered. One wallet's
 * events go out in order, one at a time; different wallets go out in parallel, so a slow or dead endpoint (each send may
 * take up to SEND_TIMEOUT_MS) holds nobody else up.
 */
export async function deliverDue(d: Deps, send: Sender): Promise<number> {
  const now = d.now();
  const due = d.db
    .query<EventRow, [number, number, number]>(
      `SELECT * FROM (
         SELECT e.*, ROW_NUMBER() OVER (PARTITION BY e.address ORDER BY e.next_at, e.id) AS rn
         FROM notify_events e JOIN webhooks w ON w.address = e.address AND w.active = 1
         WHERE e.webhook = 1 AND e.delivered_at IS NULL AND e.failed_at IS NULL AND e.next_at <= ?1
       ) WHERE rn <= ?3 ORDER BY next_at, id LIMIT ?2`,
    )
    .all(now, BATCH, PER_ENDPOINT_PER_PASS);
  const perWallet = new Map<string, EventRow[]>();
  for (const e of due) {
    const list = perWallet.get(e.address);
    if (list) list.push(e);
    else perWallet.set(e.address, [e]);
  }
  let sent = 0;
  await Promise.all(
    [...perWallet.values()].map(async (events) => {
      let failed = 0;
      for (const e of events) {
        if (failed >= STOP_AFTER_FAILURES_PER_PASS) break; // a dead endpoint is not hammered within one pass
        const w = loadWebhook(d, e.address);
        if (!w || w.active !== 1) break;
        if (await deliverOne(d, send, e, w)) sent++;
        else failed++;
      }
    }),
  );
  return sent;
}

// ---- delivery log and manual redelivery ----

interface DeliveryRow {
  id: number;
  type: string;
  task_id: string;
  idx: number;
  occurred_at: number;
  attempts: number;
  next_at: number;
  delivered_at: number | null;
  failed_at: number | null;
  last_error: string | null;
  last_status: number | null;
  last_attempt_at: number | null;
}

const DELIVERY_STATUSES = ["pending", "delivered", "failed"] as const;

/** The caller's own outbox, newest first: what was sent, what the endpoint answered, what is still waiting. */
export function listDeliveries(d: Deps, me: Address, url: URL): Record<string, unknown> {
  const num = (name: string, fallback: number | null, min: number, max: number): number | null => {
    const raw = url.searchParams.get(name);
    if (raw === null) return fallback;
    const v = Number(raw);
    if (!Number.isInteger(v) || v < min || v > max) throw bad(`${name} must be an integer ${min}–${max}`);
    return v;
  };
  const limit = num("limit", 50, 1, MAX_DELIVERIES_LIST)!;
  const before = num("before", null, 1, Number.MAX_SAFE_INTEGER);
  const status = url.searchParams.get("status");
  if (status !== null && !(DELIVERY_STATUSES as readonly string[]).includes(status)) throw bad(`status must be one of: ${DELIVERY_STATUSES.join(", ")}`);
  const rows = d.db
    .query<DeliveryRow, [string, number | null, string | null, number]>(
      `SELECT id, type, task_id, idx, occurred_at, attempts, next_at, delivered_at, failed_at, last_error, last_status, last_attempt_at
       FROM notify_events
       WHERE address = ?1 AND webhook = 1 AND (?2 IS NULL OR id < ?2)
         AND CASE ?3 WHEN 'delivered' THEN delivered_at IS NOT NULL
                     WHEN 'failed' THEN failed_at IS NOT NULL
                     WHEN 'pending' THEN delivered_at IS NULL AND failed_at IS NULL
                     ELSE 1 END
       ORDER BY id DESC LIMIT ?4`,
    )
    .all(me, before, status, limit);
  return {
    deliveries: rows.map((r) => ({
      id: `evt_${r.id}`,
      type: r.type,
      taskId: r.task_id,
      milestone: r.idx >= 0 ? r.idx : null,
      createdAt: r.occurred_at,
      status: r.delivered_at !== null ? "delivered" : r.failed_at !== null ? "failed" : "pending",
      attempts: r.attempts,
      lastAttemptAt: r.last_attempt_at,
      lastStatus: r.last_status,
      lastError: r.last_error,
      deliveredAt: r.delivered_at,
      nextAttemptAt: r.delivered_at === null && r.failed_at === null ? r.next_at : null,
    })),
    nextBefore: rows.length === limit ? rows[rows.length - 1]!.id : null,
  };
}

/**
 * Puts one of the caller's events back in the queue (a delivered one the receiver lost, or one it gave up on). It keeps its
 * id: a receiver that deduplicates on `id` should treat a redelivery as new (`x-sealcove-attempt` starts at 1 again).
 */
export function redeliver(d: Deps, me: Address, body: Record<string, unknown>): Record<string, unknown> {
  const m = typeof body.id === "string" ? /^evt_(\d{1,15})$/.exec(body.id) : null;
  if (!m) throw bad("id must be an event id such as evt_123");
  const w = loadWebhook(d, me);
  if (!w) throw notFound("no webhook is registered for this wallet");
  if (w.active !== 1) throw conflict("the webhook is switched off: register it again (the same URL keeps its history), then redeliver");
  const r = d.db
    .query("UPDATE notify_events SET delivered_at = NULL, failed_at = NULL, attempts = 0, next_at = ?3, last_error = NULL WHERE id = ?1 AND address = ?2 AND webhook = 1")
    .run(Number(m[1]), me, d.now());
  if (r.changes === 0) throw notFound("no such event for this wallet (events are kept 30 days)");
  return { ok: true, id: body.id, queued: true };
}

// ---- pull feed ----

/** A feed cursor is an outbox row id; clients treat it as opaque. */
const CURSOR = /^\d{1,15}$/;

/** An integer query parameter within [min, max]; `fallback` when absent. */
function intParam(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const v = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(v) || v < min || v > max) throw bad(`${name} must be an integer ${min}–${max}`);
  return v;
}

/** Sleeps `ms`, or until `signal` aborts, whichever is first. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = (): void => {
    clearTimeout(timer);
    signal.removeEventListener("abort", done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done);
  return promise;
}

/**
 * `GET /api/events`: the caller's events after the cursor `after`, oldest first, in the exact shape a webhook body has.
 * `next` is the id of the last event returned, or `after` again when nothing is new, so the server keeps no read position.
 * The first call puts the wallet on the feed (queueing starts then, nothing older is back-filled). With `wait` the call
 * holds, looking at the database every second, until something newer than `after` exists, the deadline passes or `signal`
 * aborts. The feed carries every event type; the webhook's event choice does not apply.
 */
export async function pullEvents(d: Deps, me: Address, url: URL, signal: AbortSignal): Promise<{ events: WebhookEvent[]; next: string }> {
  const afterParam = url.searchParams.get("after");
  if (afterParam !== null && !CURSOR.test(afterParam)) throw bad("after must be the next cursor of an earlier response");
  const after = afterParam ?? "0";
  const limit = intParam(url, "limit", FEED_DEFAULT_LIMIT, 1, FEED_MAX_LIMIT);
  const wait = intParam(url, "wait", 0, 0, FEED_MAX_WAIT_SECONDS);
  const at = d.now();
  d.db
    .query("INSERT INTO event_feeds (address, created_at, last_read_at) VALUES (?1, ?2, ?2) ON CONFLICT (address) DO UPDATE SET last_read_at = ?2")
    .run(me, at);
  const deadline = Date.now() + wait * 1000;
  const page = d.db.query<EventRow, [string, number, number]>("SELECT * FROM notify_events WHERE address = ?1 AND id > ?2 ORDER BY id LIMIT ?3");
  for (;;) {
    const rows = page.all(me, Number(after), limit);
    // The database columns are plain text; the writers above only store the values `WebhookEvent` lists.
    if (rows.length > 0) return { events: rows.map((e) => envelope(d, e) as WebhookEvent), next: String(rows[rows.length - 1]!.id) };
    const left = deadline - Date.now();
    if (left <= 0 || signal.aborted) return { events: [], next: after };
    await pause(Math.min(FEED_POLL_MS, left), signal);
  }
}

/**
 * One pass over the outbox: queue what the rows say happened, send what is due. Never throws: a notification problem must
 * not stall chain sync. Does nothing, and costs one query, while no webhook is switched on, nobody uses the feed and no
 * Telegram chat is linked. `queued` starts the other channel's sender: it is not waited for.
 */
export async function notifySweep(d: Deps, send: Sender, queued?: () => void): Promise<void> {
  try {
    if (!d.db.query("SELECT 1 FROM webhooks WHERE active = 1 UNION ALL SELECT 1 FROM event_feeds UNION ALL SELECT 1 FROM telegram_links UNION ALL SELECT 1 FROM telegram_feed LIMIT 1").get()) return;
    queueEvents(d);
    queued?.();
    await deliverDue(d, send);
  } catch (err) {
    console.error(`[api] notify sweep failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
