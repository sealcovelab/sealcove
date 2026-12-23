import { h, replace } from "../dom.ts";
import { icon } from "../icons.ts";
import { api, type WebhookDelivery, type WebhookDeliveryStatus, type WebhookInfo, type WebhookRegistered, type WebhookState } from "../api.ts";
import { state } from "../state.ts";
import { nowSec, utcDate, utcTime } from "../format.ts";
import { actionBtn, confirmDialog, copyBtn, emptyState, errorState, InputError, liveRel, setBusy, showError, skelLines, toast, UserCancelled, inlineError } from "../ui.ts";
import { pageHead, signInGate } from "../components.ts";
import {
  appendDeliveries,
  checkRegistration,
  DELIVERY_FILTERS,
  deliveryBadge,
  eventChoices,
  eventLabel,
  failuresText,
  initialEvents,
  lastResultText,
  nextAttemptText,
  registrationKind,
  statusBadge,
  subjectText,
  subscriptionText,
  type RegistrationKind,
} from "../webhook-model.ts";
import type { View } from "../router.ts";

const stamp = (unix: number): string => `${utcDate(unix)} ${utcTime(unix)}`;

/** The deliveries filter survives navigating away and back within the tab, like the finished list's. */
let filter: WebhookDeliveryStatus | "" = "";

const KIND_NOTE: Record<RegistrationKind, string> = {
  first: "Only events from now on are sent; nothing from before is replayed.",
  rotate: "Same URL as the registered one: this rotates the secret. The old secret keeps signing for 24 hours next to the new one (each delivery carries two v1 values), so you can switch without dropping events. History and queued events stay, and a switched-off endpoint is switched back on.",
  replace: "A different URL starts fresh: a new secret, and the old one stops working at once. Events still waiting for the old endpoint are dropped, and only events from now on are sent.",
  unknown: "",
};

/** The signed-in webhook manager: `GET/POST /api/webhook` and its test, deliveries, redeliver and delete routes. */
export const webhookView: View = (_p, ctx) => {
  // The secret lives outside the part that reloads, so a refresh after saving does not wipe the only copy.
  const secretSlot = h("div.wh-secret-slot");
  const body = h("div.page-body", h("div.panel.section", skelLines(6)));
  let gen = 0;

  const load = async () => {
    const mine = ++gen;
    try {
      const info = await api.webhook();
      if (ctx.signal.aborted || mine !== gen) return;
      replace(body, ...draw(info));
    } catch (e) {
      if (!ctx.signal.aborted && mine === gen) replace(body, errorState(e, () => void load()));
    }
  };

  const showSecret = (r: WebhookRegistered) => {
    replace(secretSlot, secretCard(r, () => replace(secretSlot)));
    secretSlot.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };

  const draw = (info: WebhookState): HTMLElement[] => {
    return [
      info.url === null ? introPanel() : statusPanel(info, load, () => replace(secretSlot)),
      formPanel(info, (r) => {
        showSecret(r);
        void load();
      }),
      info.url === null ? null : deliveriesPanel(info.active, ctx.signal),
    ].filter((el): el is HTMLElement => el !== null);
  };

  const paint = () => {
    gen++;
    if (!state.session) {
      replace(secretSlot);
      replace(body, signInGate("Connect to manage your webhook", "A webhook belongs to your wallet. Sign in to register an endpoint, see what was delivered and send a test."));
      return;
    }
    replace(body, h("div.panel.section", skelLines(6)));
    void load();
  };

  ctx.onState((changed) => {
    if (changed.includes("session")) paint();
  });
  paint();
  return h(
    "div.page.webhook",
    pageHead(
      "Developers · signed in",
      ["Web", h("em", "hook")],
      "SeaLCove calls your endpoint when something happens on your tasks: a request, a lock, a delivery, a payout, or a reminder that someone has to act. Every call is signed so you can tell it came from us.",
      h("a.btn.btn-ghost", { href: "/docs/api.html#webhooks" }, icon("book"), "Receiver guide"),
    ),
    secretSlot,
    body,
  );
};

/* ───────────── status ───────────── */

function introPanel(): HTMLElement {
  return h(
    "section.panel.section",
    h("h2.section-title", icon("link"), "No webhook yet"),
    h("p.muted", "Register an https endpoint below. You pick the events, SeaLCove signs each call with a secret that is shown once, and everything it sent (or could not send) is listed here so you can check and replay it."),
  );
}

/** `testOut` outlives a redraw of the panel: the test's answer stays on screen while the facts around it refresh. */
function statusPanel(w: WebhookInfo, reload: () => Promise<void>, clearSecret: () => void, testOut = h("div.wh-test", { "aria-live": "polite" })): HTMLElement {
  const panel = h("section.panel.section", { "aria-label": "Webhook status" });
  const badge = statusBadge(w);
  const failed = failuresText(w.failures);
  const chosen = w.events.length >= w.availableEvents.length ? null : w.events.map((t) => h("span.chip.chip-static.chip-sm", eventLabel(t)));

  const paintTest = (r: { ok: boolean; status: number | null; error: string | null }) => {
    if (r.ok) replace(testOut, h("p.note", icon("check"), ` Your endpoint answered HTTP ${r.status}. The signed test event arrived; it is not stored in the list below.`));
    else {
      const out = inlineError();
      showError(out, `The test failed: ${r.error ?? (r.status === null ? "no answer" : `HTTP ${r.status}`)}`);
      replace(testOut, out);
    }
  };

  panel.append(
    h("h2.section-title", icon("link"), "Your webhook"),
    h(
      "dl.kvs",
      h("div.kv", h("dt", "Endpoint"), h("dd.wh-url", h("code", w.url), copyBtn(w.url, "Copy URL"))),
      h(
        "div.kv",
        h("dt", "Status"),
        h(
          "dd",
          h(`span.pill.wh-${badge.tone}`, h("i.dot"), badge.label),
          !w.active && w.deactivatedAt ? h("div.wh-sub", `Switched off ${stamp(w.deactivatedAt)}. Save the same URL again below to switch it back on; history and queued events stay.`) : null,
          failed ? h("div.wh-sub", failed) : null,
        ),
      ),
      h("div.kv", h("dt", "Events"), h("dd", chosen ? h("div.chips", chosen) : subscriptionText(w.events, w.availableEvents))),
      h("div.kv", h("dt", "Registered"), h("dd", stamp(w.createdAt))),
      h("div.kv", h("dt", "Last accepted"), h("dd", w.lastOkAt ? [liveRel(w.lastOkAt), h("span.muted", ` · ${stamp(w.lastOkAt)}`)] : h("span.muted", "Never"))),
      w.lastError ? h("div.kv", h("dt", "Last error"), h("dd.wh-sub-error", w.lastError)) : null,
      w.previousSecretValidUntil ? h("div.kv", h("dt", "Old secret"), h("dd", `Still signs next to the new one until ${stamp(w.previousSecretValidUntil)}. Switch your receiver to the new secret before then.`)) : null,
    ),
    h(
      "div.wh-actions",
      actionBtn(
        "Send test",
        async () => {
          paintTest(await api.testWebhook());
          // The test updates "last accepted" and "last error": redraw the facts, keep its answer on screen.
          const fresh = await api.webhook();
          if (fresh.url !== null && panel.isConnected) panel.replaceWith(statusPanel(fresh, reload, clearSecret, testOut));
        },
        { variant: "primary", icon: "arrow", pending: "Sending…" },
      ),
      actionBtn(
        "Delete webhook",
        async () => {
          const yes = await confirmDialog({
            title: "Delete this webhook?",
            body: h("p", "SeaLCove stops calling ", h("code", w.url), " and forgets its secret and the list of events waiting or sent. You can register again any time, but it starts fresh."),
            cta: "Delete webhook",
            danger: true,
            icon: "trash",
          });
          if (!yes) return;
          await api.deleteWebhook();
          clearSecret();
          toast("Webhook deleted.", "ok");
          await reload();
        },
        { variant: "danger", icon: "trash" },
      ),
    ),
    testOut,
  );
  return panel;
}

/* ───────────── register / rotate ───────────── */

function formPanel(info: WebhookState, onSaved: (r: WebhookRegistered) => void): HTMLElement {
  const choices = eventChoices(info.url === null ? undefined : info.availableEvents);
  const selected = new Set(initialEvents(info, choices));
  const url = h<HTMLInputElement>("input.mono", {
    id: "wh-url",
    type: "url",
    inputmode: "url",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "https://example.com/hooks/sealcove",
    value: info.url ?? "",
  });
  const err = inlineError();
  const kindNote = h("p.help", { "aria-live": "polite" });
  const paintKind = () => {
    const kind = registrationKind(info.url, url.value);
    replace(kindNote, kind === "unknown" ? [] : [icon("info"), h("span", KIND_NOTE[kind])]);
  };
  url.addEventListener("input", paintKind);
  paintKind();

  const boxes = choices.map((c) => {
    const box: HTMLInputElement = h<HTMLInputElement>("input", {
      type: "checkbox",
      checked: selected.has(c.type),
      onchange: () => {
        if (box.checked) selected.add(c.type);
        else selected.delete(c.type);
      },
    });
    return box;
  });
  const pickAll = (on: boolean) => {
    boxes.forEach((b, i) => {
      b.checked = on;
      if (on) selected.add(choices[i]!.type);
      else selected.delete(choices[i]!.type);
    });
  };

  const save = async () => {
    const checked = checkRegistration(url.value, selected, choices);
    if (!checked.ok) throw new InputError(checked.error);
    if (registrationKind(info.url, url.value) === "replace") {
      const yes = await confirmDialog({
        title: "Switch to a new URL?",
        body: h("p", KIND_NOTE.replace),
        cta: "Switch to the new URL",
        danger: true,
        icon: "link",
      });
      if (!yes) throw new UserCancelled();
    }
    onSaved(await api.setWebhook(checked.value.url, checked.value.events));
  };

  const form = h<HTMLFormElement>(
    "form.wh-form",
    { novalidate: true },
    h("div.field", h("label", { for: "wh-url" }, "Endpoint URL", h("span.muted", "https, public host")), url),
    kindNote,
    h(
      "div.field",
      h("span", "Events", h("span.muted", `${choices.length} available`)),
      h("div.wh-pick", h("button.link-btn", { type: "button", onclick: () => pickAll(true) }, "Select all"), h("button.link-btn", { type: "button", onclick: () => pickAll(false) }, "Select none")),
      h(
        "div.wh-events",
        choices.map((c, i) => h("label.check-row", boxes[i]!, h("span", h("b", c.label), h("small.muted.wh-hint", c.hint)))),
      ),
    ),
    err,
  );
  const submit = actionBtn("Save webhook", save, { variant: "primary", icon: "check", pending: "Saving…", errorTarget: err });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!submit.disabled) submit.click();
  });
  form.append(h("div.wh-actions", submit));
  return h(
    "section.panel.section",
    { "aria-label": "Register or rotate" },
    h("h2.section-title", icon("key"), info.url === null ? "Register a webhook" : "Change the URL, the events, or rotate the secret"),
    form,
  );
}

function secretCard(r: WebhookRegistered, dismiss: () => void): HTMLElement {
  const done = actionBtn(
    "I saved it",
    async () => {
      const yes = await confirmDialog({
        title: "Hide the secret?",
        body: h("p", "It cannot be shown again. If you did not save it, register the same URL again to get a new one (the old one keeps working for 24 hours)."),
        cta: "Hide it",
        icon: "key",
      });
      if (yes) dismiss();
    },
    { variant: "primary", icon: "check" },
  );
  return h(
    "section.panel.section.wh-secret",
    { "aria-label": "Signing secret" },
    h("h2.section-title", icon("key"), "Your signing secret"),
    h("p.note.note-warn", icon("alert"), " ", h("b", "Save it now, it is not shown again."), " SeaLCove keeps it only to sign your calls; there is no way to read it back later."),
    h("div.kv-secret", h("code", r.secret), copyBtn(r.secret, "Copy secret")),
    r.previousSecretValidUntil
      ? h("p.muted.small", `Rotated: the previous secret keeps signing next to this one until ${stamp(r.previousSecretValidUntil)}. Until then every call carries two v1 values; accept it when either matches.`)
      : h("p.muted.small", "This URL starts fresh: no earlier secret signs for it."),
    h("h3.wh-sub-title", "How calls are signed"),
    h("pre.sig-preview", r.signature),
    h("p.muted.small", "Compute HMAC-SHA256 with the secret over the timestamp, a dot, and the raw request body (before parsing it). Compare it to each v1 in constant time, and reject a timestamp older than 5 minutes."),
    h("div.wh-actions", done),
  );
}

/* ───────────── deliveries ───────────── */

function deliveriesPanel(active: boolean, signal: AbortSignal): HTMLElement {
  const tabs = h("div.chips", { role: "group", "aria-label": "Filter by delivery status" });
  const slot = h("div.wh-live", { "aria-live": "polite" });
  let items: WebhookDelivery[] = [];
  let nextBefore: number | null = null;
  let generation = 0;

  const paintTabs = () =>
    replace(
      tabs,
      DELIVERY_FILTERS.map((t) =>
        h(
          "button.chip.chip-sm",
          {
            type: "button",
            "aria-pressed": String(filter === t.key),
            onclick: () => {
              if (filter === t.key) return;
              filter = t.key;
              void load();
            },
          },
          t.label,
        ),
      ),
    );

  const paintList = () => {
    if (!items.length) {
      replace(
        slot,
        emptyState({
          icon: "clock",
          title: filter ? "No deliveries with this status" : "Nothing sent yet",
          body: filter ? "Try another filter." : "Events appear here as soon as something happens on your tasks. Send a test above to check your endpoint now.",
        }),
      );
      return;
    }
    replace(
      slot,
      h(
        "div.panel.table-panel.scroll-x",
        h(
          "table.card-table.wh-table",
          h("caption.sr-only", "Webhook deliveries, newest first: event, status, attempts, the endpoint's last answer, and times"),
          h("thead", h("tr", ...["Event", "Status", "Tries", "Last answer", "Created", ""].map((t) => h("th", { scope: "col" }, t)))),
          h("tbody", items.map(row)),
        ),
      ),
      nextBefore
        ? h(
            "div.load-more",
            actionBtn(
              "Load more",
              async () => {
                const current = generation;
                const page = await api.webhookDeliveries(filter, nextBefore);
                if (signal.aborted || current !== generation) return;
                items = appendDeliveries(items, page.deliveries);
                nextBefore = page.nextBefore;
                paintList();
              },
              { variant: "ghost", icon: "arrow", pending: "Loading…" },
            ),
          )
        : null,
    );
  };

  const row = (d: WebhookDelivery): HTMLElement => {
    const badge = deliveryBadge(d);
    const next = nextAttemptText(d.nextAttemptAt, nowSec());
    const when = d.status === "delivered" ? d.deliveredAt : d.lastAttemptAt;
    return h(
      "tr",
      h(
        "td",
        { "data-label": "Event" },
        h("b", eventLabel(d.type)),
        h("div.wh-sub", h("code", d.id), " · ", d.taskId ? h("a", { href: `#/task/${d.taskId}`, title: "Open the task" }, subjectText(d)) : subjectText(d)),
      ),
      h(
        "td",
        { "data-label": "Status" },
        h(`span.pill.wh-${badge.tone}`, h("i.dot"), badge.label),
        next ? h("div.wh-sub", `next try ${next}`) : when ? h("div.wh-sub", d.status === "delivered" ? "accepted " : "last try ", liveRel(when)) : null,
      ),
      h("td.num", { "data-label": "Tries" }, String(d.attempts)),
      h("td.wh-answer", { "data-label": "Last answer" }, lastResultText(d)),
      h("td", { "data-label": "Created" }, liveRel(d.createdAt)),
      h(
        "td",
        actionBtn(
          "Redeliver",
          async () => {
            await api.redeliver(d.id);
            toast(`${d.id} is queued again with the same id; its attempt count starts over.`, "ok");
            await load();
          },
          { size: "sm", icon: "sync", pending: "Queuing…", disabled: !active, title: active ? "Send this event again, keeping its id" : "The webhook is switched off: save its URL again first" },
        ),
      ),
    );
  };

  const load = async () => {
    const current = ++generation;
    paintTabs();
    replace(slot, h("div.panel.table-panel.wh-skeleton", { "aria-busy": "true" }, skelLines(5)));
    try {
      const page = await api.webhookDeliveries(filter, null);
      if (signal.aborted || current !== generation) return;
      items = page.deliveries;
      nextBefore = page.nextBefore;
      paintList();
    } catch (e) {
      if (signal.aborted || current !== generation) return;
      replace(slot, errorState(e, () => void load()));
    }
  };

  const refresh = h<HTMLButtonElement>("button.btn.btn-ghost.btn-sm", { type: "button", onclick: () => void reloadWithBusy() }, icon("sync"), "Refresh");
  const reloadWithBusy = async () => {
    setBusy(refresh, true, "Refreshing…");
    await load();
    if (refresh.isConnected) setBusy(refresh, false);
  };

  void load();
  return h(
    "section.wh-deliveries",
    { "aria-label": "Deliveries" },
    h("div.wh-deliveries-head", h("h2.group-title", "Deliveries"), refresh),
    h(
      "p.muted.small",
      "Newest first, kept 30 days. A failed call is retried after 1 minute, 5 minutes, 30 minutes, 2 hours and 12 hours; after the sixth try it is marked failed. Redeliver puts an event back in the queue with the same id (evt_…) and starts its attempt count at 1 again: if your receiver deduplicates on the id, let a redelivery through.",
    ),
    tabs,
    slot,
  );
}
