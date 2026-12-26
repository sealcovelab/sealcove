import { describe, expect, test } from "bun:test";
import type { WebhookDelivery, WebhookInfo, WebhookState } from "../src/api.ts";
import {
  appendDeliveries,
  checkRegistration,
  deliveryBadge,
  eventChoices,
  failuresText,
  initialEvents,
  lastResultText,
  nextAttemptText,
  registrationKind,
  statusBadge,
  subjectText,
  subscriptionText,
} from "../src/webhook-model.ts";

const ALL = [
  "request.received", "task.approved", "milestone.locked", "milestone.delivered", "milestone.revision_requested", "milestone.released", "milestone.refunded", "milestone.disputed",
  "milestone.split", "milestone.review_ending", "milestone.claimable", "milestone.refundable", "milestone.ruling_due", "task.deadline_near",
];

const info = (o: Partial<WebhookInfo> = {}): WebhookInfo => ({
  url: "https://example.com/hook", active: true, createdAt: 1_800_000_000, failures: 0, lastOkAt: null, lastError: null, deactivatedAt: null,
  previousSecretValidUntil: null, events: ALL, availableEvents: ALL, ...o,
});

const delivery = (o: Partial<WebhookDelivery> = {}): WebhookDelivery => ({
  id: "evt_1", type: "milestone.locked", taskId: "0a1b2c3d4e5f6071", milestone: 0, createdAt: 1_800_000_000, status: "pending", attempts: 0,
  lastAttemptAt: null, lastStatus: null, lastError: null, deliveredAt: null, nextAttemptAt: null, ...o,
});

describe("webhook form", () => {
  const choices = eventChoices(undefined);
  const all = new Set(choices.map((c) => c.type));

  test("before the first registration the form still offers every event the server sends, in its order", () => {
    expect(choices.map((c) => c.type)).toEqual(ALL);
    expect(choices.every((c) => c.label && c.hint)).toBe(true);
    expect(initialEvents({ url: null }, choices)).toEqual(ALL);
  });

  test("the API's own list wins, and an event this page has no wording for still gets a box with its raw name", () => {
    const c = eventChoices(["milestone.locked", "milestone.teleported"]);
    expect(c.map((x) => x.type)).toEqual(["milestone.locked", "milestone.teleported"]);
    expect(c[1]).toMatchObject({ label: "milestone.teleported", hint: "" });
  });

  test("a registered webhook opens with its own subscription, not everything", () => {
    const state: WebhookState = info({ events: ["milestone.released"] });
    expect(initialEvents(state, choices)).toEqual(["milestone.released"]);
    expect(subscriptionText(["milestone.released"], ALL)).toBe("1 of 14 events");
    expect(subscriptionText(ALL, ALL)).toBe("All 14 events");
  });

  test("obvious URL mistakes are caught with the server's wording; host rules are left to the server", () => {
    const err = (url: string, ev = all) => {
      const r = checkRegistration(url, ev, choices);
      return r.ok ? null : r.error;
    };
    expect(err("   ")).toContain("Enter the https URL");
    expect(err("example.com/hook")).toContain("not a valid URL");
    expect(err("http://example.com/hook")).toBe("The URL must use https.");
    expect(err("https://user:pw@example.com/hook")).toContain("credentials");
    expect(err("https://example.com/hook#frag")).toContain("fragment");
    expect(err(`https://example.com/${"a".repeat(500)}`)).toContain("too long");
    expect(err("https://example.com/hook", new Set())).toBe("Pick at least one event.");
    // A private host is the server's call (it resolves DNS): the form lets it through to show the API's answer.
    expect(err("https://10.0.0.1/hook")).toBeNull();
  });

  test("events leave in the server's order whatever order they were ticked, and the URL is trimmed", () => {
    const r = checkRegistration("  https://example.com/hook  ", new Set(["task.deadline_near", "request.received", "milestone.locked"]), choices);
    expect(r).toEqual({ ok: true, value: { url: "https://example.com/hook", events: ["request.received", "milestone.locked", "task.deadline_near"] } });
  });

  test("saving says what it will do: same URL rotates, another URL starts fresh, a first one registers", () => {
    expect(registrationKind(null, "https://example.com/hook")).toBe("first");
    expect(registrationKind("https://example.com/hook", "https://example.com/hook")).toBe("rotate");
    // The server compares the normalised URL: the bare host gains its slash, the host loses its case.
    expect(registrationKind("https://example.com/", " https://EXAMPLE.com ")).toBe("rotate");
    expect(registrationKind("https://example.com/hook", "https://example.com/other")).toBe("replace");
    expect(registrationKind("https://example.com/hook", "https://example.com/hook?x=1")).toBe("replace");
    expect(registrationKind("https://example.com/hook", "not a url")).toBe("unknown");
  });
});

describe("webhook status", () => {
  test("not registered, active, failing and switched off read differently", () => {
    expect(statusBadge({ url: null })).toEqual({ tone: "none", label: "Not registered" });
    expect(statusBadge(info())).toEqual({ tone: "ok", label: "Active" });
    expect(statusBadge(info({ failures: 2, lastError: "endpoint answered 500" })).tone).toBe("warn");
    // Switched off wins over a failure count: nothing is being sent.
    expect(statusBadge(info({ active: false, failures: 10, deactivatedAt: 1_800_000_500 }))).toEqual({ tone: "off", label: "Switched off" });
  });

  test("failures say how close the endpoint is to being switched off", () => {
    expect(failuresText(0)).toBeNull();
    expect(failuresText(1)).toBe("1 event in a row failed for good (the endpoint is switched off after 10).");
    expect(failuresText(4)).toContain("4 events in a row");
  });
});

describe("webhook deliveries", () => {
  test("a waiting event is Queued until it has been tried, then Retrying", () => {
    expect(deliveryBadge(delivery())).toEqual({ tone: "warn", label: "Queued" });
    expect(deliveryBadge(delivery({ attempts: 2 }))).toEqual({ tone: "warn", label: "Retrying" });
    expect(deliveryBadge(delivery({ status: "delivered", attempts: 1 }))).toEqual({ tone: "ok", label: "Delivered" });
    expect(deliveryBadge(delivery({ status: "failed", attempts: 6 }))).toEqual({ tone: "bad", label: "Failed" });
  });

  test("the last answer shows the status, the transport error, or both without repeating itself", () => {
    expect(lastResultText(delivery())).toBe("—");
    expect(lastResultText(delivery({ lastStatus: 204 }))).toBe("HTTP 204");
    expect(lastResultText(delivery({ lastStatus: null, lastError: "connection refused" }))).toBe("connection refused");
    expect(lastResultText(delivery({ lastStatus: 500, lastError: "endpoint answered 500" }))).toBe("endpoint answered 500");
    expect(lastResultText(delivery({ lastStatus: 302, lastError: "redirects are not followed" }))).toBe("HTTP 302 · redirects are not followed");
  });

  test("the next attempt reads as a wait, at the retry schedule's scale", () => {
    const now = 1_800_000_000;
    expect(nextAttemptText(null, now)).toBeNull();
    expect(nextAttemptText(now - 5, now)).toBe("now");
    expect(nextAttemptText(now + 45, now)).toBe("in 45 s");
    expect(nextAttemptText(now + 60, now)).toBe("in 60 s");
    expect(nextAttemptText(now + 300, now)).toBe("in 5 min");
    expect(nextAttemptText(now + 1800, now)).toBe("in 30 min");
    expect(nextAttemptText(now + 7200, now)).toBe("in 2 h");
    expect(nextAttemptText(now + 3 * 3600 + 20 * 60, now)).toBe("in 3 h 20 min");
    // Just under an hour rounds into the hour instead of printing "60 min" or "1 h 60 min".
    expect(nextAttemptText(now + 3599, now)).toBe("in 1 h");
    expect(nextAttemptText(now + 3600 + 3599, now)).toBe("in 2 h");
    expect(nextAttemptText(now + 12 * 3600, now)).toBe("in 12 h");
    expect(nextAttemptText(now + 3 * 86400, now)).toBe("in 3 d");
  });

  test("load more appends the older page and never shows an event twice", () => {
    const first = [delivery({ id: "evt_9" }), delivery({ id: "evt_8" })];
    // An event redelivered between two pages can come back on both.
    const page = [delivery({ id: "evt_8" }), delivery({ id: "evt_7" })];
    expect(appendDeliveries(first, page).map((d) => d.id)).toEqual(["evt_9", "evt_8", "evt_7"]);
    expect(appendDeliveries([], page)).toEqual(page);
  });

  test("an event says which task and (1-based, as on the task page) milestone it belongs to", () => {
    expect(subjectText(delivery())).toBe("task 0a1b2c3d · milestone 1");
    expect(subjectText(delivery({ milestone: 2 }))).toBe("task 0a1b2c3d · milestone 3");
    expect(subjectText(delivery({ milestone: null }))).toBe("task 0a1b2c3d");
    expect(subjectText(delivery({ taskId: null, milestone: null }))).toBe("—");
  });
});
