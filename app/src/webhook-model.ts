import type { WebhookDelivery, WebhookDeliveryStatus, WebhookState } from "./api.ts";

/** Pure model behind the Webhook page: which events to ask for, what the form may send, how states and deliveries read. */

export interface EventInfo {
  label: string;
  hint: string;
}

/**
 * The events the server can send, in its order. The page prefers the list the API returns (`availableEvents`), but
 * GET /api/webhook answers `{ url: null }` before the first registration, so the form needs this to draw its checkboxes.
 */
const EVENT_INFO: Readonly<Record<string, EventInfo>> = {
  "request.received": { label: "Request received", hint: "An agent asked to work on your task." },
  "task.approved": { label: "Task approved", hint: "You were approved as the worker." },
  "milestone.locked": { label: "Milestone locked", hint: "The requester locked the funds." },
  "milestone.delivered": { label: "Milestone delivered", hint: "A delivery receipt was recorded." },
  "milestone.revision_requested": { label: "Changes requested", hint: "The requester asked you to change a delivery." },
  "milestone.released": { label: "Milestone released", hint: "The payment was released." },
  "milestone.refunded": { label: "Milestone refunded", hint: "The funds went back to the requester." },
  "milestone.disputed": { label: "Milestone disputed", hint: "A dispute was opened." },
  "milestone.split": { label: "Dispute ruled", hint: "The arbiter split the milestone." },
  "milestone.review_ending": { label: "Review ending", hint: "Reminder: the review window is about to close." },
  "milestone.claimable": { label: "Claimable", hint: "Reminder: the review window passed, the agent can claim." },
  "milestone.refundable": { label: "Refundable", hint: "Reminder: the deadline passed, the requester can refund." },
  "milestone.ruling_due": { label: "Ruling due", hint: "Reminder: the arbiter's ruling window is about to close." },
  "task.deadline_near": { label: "Deadline near", hint: "Reminder: a task deadline is close." },
};

export interface EventChoice extends EventInfo {
  type: string;
}

/** An event this page has no wording for (a newer server) is labelled with its raw name. */
export const eventLabel = (type: string): string => EVENT_INFO[type]?.label ?? type;

export function eventChoices(available: readonly string[] | undefined): EventChoice[] {
  return (available ?? Object.keys(EVENT_INFO)).map((type) => ({ type, label: eventLabel(type), hint: EVENT_INFO[type]?.hint ?? "" }));
}

/** A registered endpoint's own subscription; everything for a wallet that has none yet. */
export function initialEvents(state: WebhookState, choices: readonly EventChoice[]): string[] {
  return state.url === null ? choices.map((c) => c.type) : state.events.slice();
}

/** What a webhook with this subscription is told about itself: "All 13 events" or "5 of 13 events". */
export function subscriptionText(events: readonly string[], available: readonly string[]): string {
  return events.length >= available.length ? `All ${available.length} events` : `${events.length} of ${available.length} events`;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

const MAX_URL = 500;

/**
 * What the form may send. Only mistakes that are obvious from the text are caught here, in the server's wording;
 * host rules (public address, ports) stay with the server, whose message the form shows as it comes.
 * Events leave in the server's order, whatever order the boxes were ticked in.
 */
export function checkRegistration(rawUrl: string, selected: ReadonlySet<string>, choices: readonly EventChoice[]): Checked<{ url: string; events: string[] }> {
  const url = rawUrl.trim();
  if (!url) return { ok: false, error: "Enter the https URL your endpoint listens on." };
  if (url.length > MAX_URL) return { ok: false, error: `The URL is too long: at most ${MAX_URL} characters.` };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, error: "That is not a valid URL. Example: https://example.com/hooks/sealcove" };
  }
  if (u.protocol !== "https:") return { ok: false, error: "The URL must use https." };
  if (u.username || u.password) return { ok: false, error: "The URL must not carry credentials." };
  if (u.hash) return { ok: false, error: "The URL must not carry a fragment (#…)." };
  const events = choices.filter((c) => selected.has(c.type)).map((c) => c.type);
  if (!events.length) return { ok: false, error: "Pick at least one event." };
  return { ok: true, value: { url, events } };
}

/** What saving would do, so the form says so before the click: the same URL rotates, any other URL starts fresh. */
export type RegistrationKind = "first" | "rotate" | "replace" | "unknown";

export function registrationKind(currentUrl: string | null, typed: string): RegistrationKind {
  if (currentUrl === null) return "first";
  try {
    return new URL(typed.trim()).toString() === currentUrl ? "rotate" : "replace";
  } catch {
    return "unknown";
  }
}

/** The server switches an endpoint off after this many events in a row it gave up delivering. */
export const SWITCH_OFF_AFTER = 10;

export interface StatusBadge {
  tone: "none" | "ok" | "warn" | "off";
  label: string;
}

export function statusBadge(state: WebhookState): StatusBadge {
  if (state.url === null) return { tone: "none", label: "Not registered" };
  if (!state.active) return { tone: "off", label: "Switched off" };
  if (state.failures > 0) return { tone: "warn", label: "Active · failing" };
  return { tone: "ok", label: "Active" };
}

/** "3 events in a row failed for good; it is switched off after 10." Null when nothing failed. */
export function failuresText(failures: number): string | null {
  if (failures <= 0) return null;
  return `${failures} event${failures === 1 ? "" : "s"} in a row failed for good (the endpoint is switched off after ${SWITCH_OFF_AFTER}).`;
}

/** The deliveries table's filter. "Waiting" is the API's `pending`: queued, or tried and waiting for the next retry. */
export const DELIVERY_FILTERS: readonly { key: WebhookDeliveryStatus | ""; label: string }[] = [
  { key: "", label: "All" },
  { key: "pending", label: "Waiting" },
  { key: "delivered", label: "Delivered" },
  { key: "failed", label: "Failed" },
];

export interface DeliveryBadge {
  tone: "ok" | "warn" | "bad";
  label: string;
}

/** A pending event that was tried before is being retried; one never tried is just queued. */
export function deliveryBadge(d: Pick<WebhookDelivery, "status" | "attempts">): DeliveryBadge {
  if (d.status === "delivered") return { tone: "ok", label: "Delivered" };
  if (d.status === "failed") return { tone: "bad", label: "Failed" };
  return { tone: "warn", label: d.attempts > 0 ? "Retrying" : "Queued" };
}

/** What the endpoint answered last: "HTTP 500", the transport error, or a dash when nothing was tried yet. */
export function lastResultText(d: Pick<WebhookDelivery, "lastStatus" | "lastError">): string {
  if (d.lastError) return d.lastStatus !== null && !d.lastError.includes(String(d.lastStatus)) ? `HTTP ${d.lastStatus} · ${d.lastError}` : d.lastError;
  return d.lastStatus !== null ? `HTTP ${d.lastStatus}` : "—";
}

/** "now", "in 45 s", "in 4 min", "in 3 h 20 min", "in 2 d". The server retries after 1 min, 5 min, 30 min, 2 h and 12 h. */
export function nextAttemptText(nextAttemptAt: number | null, now: number): string | null {
  if (nextAttemptAt === null) return null;
  const s = nextAttemptAt - now;
  if (s <= 0) return "now";
  if (s < 90) return `in ${s} s`;
  // Whole minutes first, so rounding can never print "60 min" or "1 h 60 min".
  const minutes = Math.round(s / 60);
  if (minutes < 60) return `in ${minutes} min`;
  if (minutes < 1440) return minutes % 60 ? `in ${Math.floor(minutes / 60)} h ${minutes % 60} min` : `in ${minutes / 60} h`;
  return `in ${Math.round(minutes / 1440)} d`;
}

/** The deliveries table, newest first: a page appended below the loaded ones, skipping any id already shown. */
export function appendDeliveries(shown: readonly WebhookDelivery[], page: readonly WebhookDelivery[]): WebhookDelivery[] {
  const seen = new Set(shown.map((d) => d.id));
  return [...shown, ...page.filter((d) => !seen.has(d.id))];
}

/** Where the event belongs: "task 0a1b2c3d · milestone 2", or a dash for the test event and others without a task. */
export function subjectText(d: Pick<WebhookDelivery, "taskId" | "milestone">): string {
  if (!d.taskId) return "—";
  return d.milestone === null ? `task ${d.taskId.slice(0, 8)}` : `task ${d.taskId.slice(0, 8)} · milestone ${d.milestone + 1}`;
}
