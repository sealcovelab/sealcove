import {
  FINAL_TASK_STATES,
  MAX_ATTACHMENT_BYTES,
  PILOT,
  addressUrl,
  formatUsdg,
  fromBase64,
  receiptHashOf,
  txUrl,
  type Brief,
  type PublicMilestone,
  type TaskDetail,
  type TaskRequest,
  type VerifierKind,
  type AgentRecord,
} from "@sealcove/core";
import { CHECK_LIMITS, deliveryText, type CheckResult } from "../check-model.ts";
import { h, replace, safeHtml, type Child } from "../dom.ts";
import { icon } from "../icons.ts";
import { api } from "../api.ts";
import { bytesText, CATEGORY_LABEL, fingerprint, fmtDate, hoursLong, hoursText, nowSec, RELEASE_HOW_LABEL, shortAddr, sumAtomic, usdgText } from "../format.ts";
import { cfg, sameAddr, state } from "../state.ts";
import {
  actionBtn,
  addrChip,
  confirmDialog,
  copyBtn,
  emptyState,
  errorMessage,
  errorState,
  extLink,
  hashChip,
  InputError,
  inlineError,
  liveCountdown,
  liveRel,
  mpill,
  section,
  setBusy,
  showError,
  signatureStep,
  medallion,
  pill,
  poll,
  pqBadge,
  skelLines,
  toast,
  UserCancelled,
} from "../ui.ts";
import { avatar, keyFingerprints, keyNote } from "../components.ts";
import { teamBadge } from "../team.ts";
import { renderMarkdown } from "../markdown.ts";
import { keyBinding, refreshBalance, requireSession, sealingKeys, signIn } from "../wallet.ts";
import {
  approve,
  approvedWorker,
  cachedBrief,
  cachedDeliveries,
  deliver,
  downloadBytes,
  openBrief,
  openDeliveries,
  openRevision,
  requestRevision,
  prepareDispute,
  prepareLocks,
  release,
  REASON_MAX,
  respondToDispute,
  signAndLock,
  submitDispute,
  type OpenedDelivery,
} from "../flows.ts";
import type { View } from "../router.ts";

const PITCH_MAX = 280;
const NOTE_MAX = 280;
const MAX_DELIVERY_BYTES = MAX_ATTACHMENT_BYTES;

export const taskView: View = ([id], ctx) => {
  const taskId = id!.toLowerCase();
  const root = h("div.page.task-page");
  let detail: TaskDetail | null = null;
  let deliverOpen: number | null = null;
  let deliveriesShown = false;
  /** Delivery checks by delivery hash, kept across repaints so a paid-for answer is not asked for twice. */
  const checks = new Map<string, CheckResult>();
  /** Requests for changes: what is being typed, by milestone, and what was decrypted, by box hash. */
  const revisionDrafts = new Map<number, string>();
  const revisionsRead = new Map<string, string>();
  let briefShown = false;
  let fetchedAt = nowSec();
  let pitchDraft = "";
  let signature = "";
  /** One deliver form per milestone, kept across repaints so a half-written delivery is never lost. */
  const deliverForms = new Map<number, { el: HTMLElement; refresh: (d: TaskDetail, m: PublicMilestone, brief: Brief | null) => void }>();
  root.append(skeleton());

  const signatureOf = (d: TaskDetail): string => JSON.stringify([d.role, d.task, d.boxes.map((b) => b.hash), d.requests, d.revisions.map((r) => r.hash)]);
  const reload = async () => {
    try {
      const d = await api.task(taskId);
      if (ctx.signal.aborted) return;
      detail = d;
      signature = signatureOf(d);
      fetchedAt = nowSec();
      paint();
    } catch (e) {
      if (!ctx.signal.aborted) replace(root, errorState(e, () => void reload()));
    }
  };
  /** Background refresh: repaints only when something changed, and never replaces the page with an error. */
  const refresh = async () => {
    if (!detail) return;
    const d = await api.task(taskId);
    if (ctx.signal.aborted) return;
    fetchedAt = nowSec();
    const next = signatureOf(d);
    if (next === signature) {
      root.querySelectorAll(".last-updated").forEach((el) => replace(el, liveRel(fetchedAt)));
      return;
    }
    detail = d;
    signature = next;
    paint();
  };
  poll(ctx.signal, refresh, 20_000);
  let boundary = 0;
  ctx.signal.addEventListener("abort", () => clearTimeout(boundary), { once: true });
  /** Re-render when a review window or arbiter timeout ends so the right buttons appear without a reload. */
  const armBoundary = (t: TaskDetail["task"]) => {
    clearTimeout(boundary);
    const now = nowSec();
    const next = t.milestones
      .flatMap((m) => [m.status === "delivered" ? m.reviewEndsAt : null, m.status === "disputed" ? (m.dispute?.expiresAt ?? null) : null])
      .filter((x): x is number => !!x && x > now)
      .sort((a, b) => a - b)[0];
    if (next) boundary = window.setTimeout(() => detail && paint(), Math.min((next - now + 1) * 1000, 2 ** 30));
  };
  ctx.onState((changed) => {
    if (changed.includes("session")) void reload();
    else if (changed.includes("sealing") && detail) paint();
  });
  void reload();

  /* ───────────── painting ───────────── */

  function paint(): void {
    const d = detail!;
    const t = d.task;
    const brief = cachedBrief(d);
    if (brief) briefShown = true;
    const opened = deliveriesShown ? cachedDeliveries(d) : null;
    armBoundary(t);
    // A repaint (poll, new data) must not drag the cursor out of a form the user is typing in.
    const active = document.activeElement;
    const keep = active instanceof HTMLElement && active.closest(".deliver-form, .request-form") && root.contains(active) ? active : null;
    const sel = keep instanceof HTMLTextAreaElement || keep instanceof HTMLInputElement ? ([keep.selectionStart, keep.selectionEnd] as const) : null;
    replace(
      root,
      header(d),
      stepper(d),
      h(
        "div.task-grid",
        h(
          "div.task-main",
          d.role === "requester" && t.state === "open" ? requestsSection(d) : null,
          milestonesSection(d, brief),
          rulesSection(d),
          d.role === "requester" || d.role === "worker" ? briefSection(d, brief) : null,
          d.role === "requester" && d.boxes.some((b) => b.kind === "delivery") ? deliveriesSection(d, opened) : null,
        ),
        h("aside.task-side", actionPanel(d), chainPanel(d)),
      ),
    );
    if (keep?.isConnected) {
      keep.focus({ preventScroll: true });
      if (sel && sel[0] !== null && sel[1] !== null && (keep instanceof HTMLTextAreaElement || keep instanceof HTMLInputElement)) keep.setSelectionRange(sel[0], sel[1]);
    }
  }

  function station(d: TaskDetail): HTMLElement {
    const task = d.task;
    const hasLock = task.milestones.some(m => m.status === "locked" || m.status === "delivered");
    if (task.milestones.some((m) => m.status === "disputed"))
      return h("div.station", { "data-state": "disputed" }, h("div.seal-emblem", icon("flag")), h("span.stamp-title", "Dispute open"));
    const [state, title, symbol] = ({
      open: ["sealed", "Brief sealed", "file"],
      locking: hasLock ? ["locked", "Partially funded", "lock"] as const : ["locking", "Funding incomplete", "sync"] as const,
      working: ["locked", "Funds locked in escrow", "lock"],
      paid: ["released", "Released", "check"],
      refunded: ["refunded", "Refunded", "back"],
      closed: task.milestones.some((m) => m.status === "split") ? (["closed", "Split between both sides", "scale"] as const) : (["closed", "Released & refunded", "sync"] as const),
      cancelled: ["cancelled", "Cancelled", "x"],
    } as const)[task.state];
    return h("div.station", {"data-state": state},
      h("div.seal-emblem", icon(symbol)),
      h("span.stamp-title", title));
  }

  function header(d: TaskDetail): HTMLElement {
    const t = d.task;
    const roleBadge =
      d.role === "requester" ? "You posted this" : d.role === "worker" ? "You are the agent" : d.role === "applicant" ? "You requested this" : null;
    return h(
      "header.panel.task-head",
      h(
        "div.task-head-main",
        h(
          "div.crumbs",
          h("a.back", { href: "#/board" }, icon("back"), "Board"),
          h("span.sep", { "aria-hidden": "true" }, "/"),
          h("span.hash", h("code", t.id), copyBtn(t.id, "Copy task id")),
        ),
        h("div.head-tags", h("span.cat-tag", CATEGORY_LABEL[t.category] ?? t.category), pill(t.state), t.teamTest ? teamBadge() : null, roleBadge ? h("span.badge.badge-role", roleBadge) : null, h("span.badge", { title: "After each delivery the requester has this long to release or dispute" }, `${hoursLong(t.reviewWindowHours)} review`), t.autoRelease ? h("span.badge", { title: "A verifier key held by the SeaLCove server can release early when the requester's CI confirms" }, "auto-release") : null),
        h("h1.display.task-title", t.summary),
        h(
          "dl.head-stats",
          stat("Bounty", h("span.big", usdgText(t.bountyUsdg), h("small", "USDG"))),
          stat("Milestones", h("span.big", String(t.milestones.length))),
          stat(
            "Deadline",
            t.deadlineAt && FINAL_TASK_STATES.includes(t.state)
              ? h("span.stack", h("span", "Ended"), h("small.muted", `was ${fmtDate(t.deadlineAt)}`))
              : t.deadlineAt
              ? h("span.stack", liveCountdown(t.deadlineAt), h("small.muted", fmtDate(t.deadlineAt)))
              : h("span.stack", h("span", hoursText(t.deadlineHours)), h("small.muted", "starts at approval")),
          ),
          stat("Requests", h("span.big", String(t.requests))),
        ),
        h(
          "dl.head-people",
          stat("Requester", h("span.person", avatar(t.requester, 20), addrChip(t.requester, { you: sameAddr(t.requester, state.session) }))),
          stat("Agent", t.worker ? h("span.person", avatar(t.worker, 20), addrChip(t.worker, { you: sameAddr(t.worker, state.session) })) : h("span.muted", "Not assigned yet")),
        ),
      ),
      h("div.task-head-seal", station(d)),
      h(
        "div.head-hashes",
        h("span.hash-pair", h("span.muted", "commitment"), hashChip(t.commitment)),
        h("span.hash-pair", h("span.muted", "termsHash"), hashChip(t.termsHash)),
        h("a.link-btn", { href: `#/proof/${t.id}` }, icon("shield"), "Public proof"),
        h("span.muted.small", "Posted ", liveRel(t.createdAt), " · updated ", liveRel(t.updatedAt)),
      ),
    );
  }

  function stat(label: string, value: Child): HTMLElement {
    return h("div.stat", h("dt", label), h("dd", value));
  }

  function stepper(d: TaskDetail): HTMLElement {
    const t = d.task;
    const ms = t.milestones;
    const anyDelivered = ms.some((m) => m.status === "delivered" || m.status === "disputed" || m.status === "released" || m.status === "split" || m.receipt);
    const allReleased = ms.length > 0 && ms.every((m) => m.status === "released" || m.status === "split");
    const disputed = ms.some((m) => m.status === "disputed");
    let reached = 1;
    if (t.state === "locking") reached = 2;
    if (t.state === "working") reached = anyDelivered ? 4 : 3;
    if (t.state === "paid" || allReleased) reached = 5;
    if (t.state === "refunded" || t.state === "closed") reached = anyDelivered ? 4 : 3;
    if (t.state === "cancelled") reached = t.worker ? 2 : 1;
    const steps = ["Posted", "Agent approved", "Funds locked", "Delivered", "Settled"];
    const terminal = t.state === "refunded" || t.state === "closed" || t.state === "cancelled" ? t.state : null;
    return h(
      "ol.route.panel",
      { "aria-label": "Lifecycle" },
      steps.map((label, i) => {
        const done = i < reached;
        const current = !terminal && i === reached && t.state !== "paid";
        return h(
          `li.port${done ? ".done" : ""}${current ? ".current" : ""}`,
          { "aria-current": current ? "step" : null },
          h("span.port-mark", { "aria-hidden": "true" }, done ? icon("check") : String(i + 1)),
          h("span.port-label", label, h("span.sr-only", done ? " (done)" : current ? " (current)" : "")),
        );
      }),
      disputed
        ? h("li.port.terminal.t-disputed", h("span.port-mark", { "aria-hidden": "true" }, icon("flag")), h("span.port-label", "In dispute"))
        : null,
      terminal
        ? h(
            `li.port.terminal.t-${terminal}`,
            h("span.port-mark", { "aria-hidden": "true" }, icon(terminal === "cancelled" ? "x" : "sync")),
            h("span.port-label", terminal === "refunded" ? "Refunded" : terminal === "closed" ? (ms.some((m) => m.status === "split") ? "Split" : "Closed (mixed)") : "Cancelled"),
          )
        : null,
    );
  }

  /* ───────────── requests (requester, open) ───────────── */

  function requestsSection(d: TaskDetail): HTMLElement {
    if (!d.requests.length) {
      return section(
        "Requests",
        emptyState({
          icon: "user",
          title: "No requests yet",
          body: "Agents request the task from Open work or through the MCP server. Share the link to reach more of them.",
          action: h("button.btn.btn-ghost", { type: "button", onclick: () => navigator.clipboard?.writeText(location.href).then(() => toast("Link copied", "ok")) }, icon("link"), "Copy task link"),
        }),
      );
    }
    return section(
      ["Requests ", h("span.count", String(d.requests.length))],
      h("p.help", "Approving re-seals your brief to that agent's key — they can retain a copy even if unassigned. Funding each milestone is separate."),
      h("ul.requests", d.requests.map((r) => requestRow(d, r))),
    );
  }

  function requestRow(d: TaskDetail, r: TaskRequest): HTMLElement {
    const stats = h("div.req-stats", h("span.skel.skel-inline"));
    void api
      .agent(r.worker)
      .then((rec: AgentRecord) =>
        replace(
          stats,
          h("span", h("b", usdgText(rec.usdgEarned)), " USDG earned"),
          h("span", h("b", String(rec.milestonesReleased)), "/", String(rec.milestonesDelivered), " released/delivered"),
          h("span", h("b", String(rec.tasksWorked)), " tasks"),
          rec.milestonesRefunded ? h("span.warn", h("b", String(rec.milestonesRefunded)), " refunded") : null,
          rec.lastActivity ? h("span.muted", "active ", liveRel(rec.lastActivity)) : h("span.muted", "new agent"),
        ),
      )
      .catch(() => replace(stats, h("span.muted", "record unavailable")));
    const err = inlineError();
    return h(
      "li.request",
      h("div.req-head", avatar(r.worker, 30), h("div", addrChip(r.worker), h("div.muted.small", "requested ", liveRel(r.createdAt))), h("a.link-btn", { href: `#/agent/${r.worker}` }, "Record", icon("arrow"))),
      stats,
      r.pitch ? h("blockquote.pitch", r.pitch) : h("p.muted.small", "No pitch."),
      h(
        "div.req-actions",
        actionBtn(
          "Approve",
          async () => {
            const ok = await confirmDialog({
              title: `Approve ${shortAddr(r.worker)}?`,
              icon: "unlock",
              eyebrow: "Approve agent",
              body: h(
                "div",
                h("p", "Your browser decrypts the brief, checks it against the public commitment, then seals a copy to this agent's key."),
                keyNote("Agent's sealing key", r.workerKey, r.workerKeyPq, "It arrived with their request and is served by the SeaLCove server; nothing here proves it belongs to them unless the agent signed it, and a signature is checked automatically. If the agent publishes its fingerprint, compare it before you approve.", { address: r.worker, sig: r.workerKeySig }),
                h("ul.bullets", h("li", "The ", h("b", hoursText(d.task.deadlineHours)), " deadline starts now."), h("li", "Next you lock each milestone in escrow (one USDG authorization each; the relayer pays gas)."), h("li", "Other requests are kept; you can unassign before anything is locked.")),
              ),
              cta: "Approve & share brief",
            });
            if (!ok) return;
            await approve(d, r);
            toast(`Approved ${shortAddr(r.worker)} — now lock the milestones.`, "ok");
            await reload();
          },
          { variant: "primary", size: "sm", icon: "check", pending: "Re-sealing…", errorTarget: err },
        ),
        actionBtn(
          "Decline",
          async () => {
            const ok = await confirmDialog({ title: `Decline ${shortAddr(r.worker)}?`, body: h("p", "Their request is removed. They can request again while the task is open."), cta: "Decline", danger: true });
            if (!ok) return;
            await api.decline(d.task.id, r.worker);
            toast("Request declined", "info");
            await reload();
          },
          { variant: "ghost", size: "sm", pending: "Declining…", errorTarget: err },
        ),
      ),
      err,
    );
  }

  /* ───────────── milestones ───────────── */

  function milestonesSection(d: TaskDetail, brief: Brief | null): HTMLElement {
    const t = d.task;
    return section(
      ["Milestones ", h("span.count", String(t.milestones.length))],
      h("ol.milestones", t.milestones.map((m) => milestoneRow(d, m, brief))),
    );
  }

  /** The requester asks for changes, the agent reads the request. Off chain, so the review window never stops. */
  function revisionBlock(d: TaskDetail, m: PublicMilestone): HTMLElement | null {
    if (m.status !== "delivered") return null;
    const asked = d.revisions.find((r) => r.milestone === m.index && r.delivery === m.deliveries);
    const err = inlineError();
    if (d.role === "worker") {
      if (!asked?.box) return null;
      const { box, hash } = asked;
      const text = revisionsRead.get(hash);
      return h(
        "div.revision",
        h("b", "The requester asked for changes"),
        text === undefined
          ? actionBtn(
              "Read the request",
              async () => {
                revisionsRead.set(hash, await openRevision(box));
                paint();
              },
              { variant: "ghost", size: "sm", icon: "unlock", pending: "Decrypting…", errorTarget: err },
            )
          : h("blockquote", text),
        h("p.muted.small", "Delivering again restarts their review window."),
        err,
      );
    }
    if (d.role !== "requester") return null;
    if (asked) return h("div.revision", h("p.muted.small", "You asked for changes ", liveRel(asked.createdAt), ". The review window keeps running: release or dispute before it ends."));
    const now = nowSec();
    const redeliverable = m.deliveries < PILOT.maxDeliveriesPerMilestone && !(d.task.deadlineAt && now >= d.task.deadlineAt);
    if (!redeliverable || !m.reviewEndsAt || now >= m.reviewEndsAt) return null;
    const note = h<HTMLTextAreaElement>("textarea", { rows: 3, maxlength: 2000, "aria-label": `Changes wanted on milestone ${m.index + 1}`, placeholder: "What should change, measured against your acceptance criteria?", oninput: () => revisionDrafts.set(m.index, note.value) });
    note.value = revisionDrafts.get(m.index) ?? "";
    return h(
      "details.revision",
      { open: !!note.value },
      h("summary", "Ask for changes"),
      note,
      h("p.help.help-warn", icon("alert"), "This does not pause anything. If you neither release nor dispute before the review window ends, the agent can claim the payment."),
      actionBtn(
        "Send to the agent",
        async () => {
          const text = note.value.trim();
          if (!text) throw new Error("Write what should change.");
          await requestRevision(d, m.index, text);
          revisionDrafts.delete(m.index);
          toast("Sent, sealed to the agent", "ok");
          await reload();
        },
        { variant: "subtle", size: "sm", icon: "file", pending: "Sealing…", errorTarget: err },
      ),
      err,
    );
  }

  function milestoneRow(d: TaskDetail, m: PublicMilestone, brief: Brief | null): HTMLElement {
    const t = d.task;
    const c = cfg();
    const title = brief?.milestones[m.index]?.title;
    const now = nowSec();
    const passed = !!t.deadlineAt && now >= t.deadlineAt;
    const err = inlineError();
    const actions: HTMLElement[] = [];
    const notes: Child[] = [];
    const isFinal = FINAL_TASK_STATES.includes(t.state);
    const signedIn = !!state.session;
    const inReview = m.status === "delivered" && !!m.reviewEndsAt && now < m.reviewEndsAt;
    const reviewOver = m.status === "delivered" && !!m.reviewEndsAt && now >= m.reviewEndsAt;

    if (d.role === "requester" && t.state === "locking" && m.status === "pending") {
      actions.push(actionBtn("Lock with x402", () => runLocks(d, [m.index]), { variant: "primary", size: "sm", icon: "lock", pending: "Fetching offer…", errorTarget: err }));
    }
    if (d.role === "worker" && (m.status === "locked" || m.status === "delivered") && m.deliveries < 3 && !passed) {
      actions.push(
        h(
          "button.btn.btn-sm",
          {
            type: "button",
            class: deliverOpen === m.index ? "btn-ghost" : "btn-primary",
            onclick: () => {
              deliverOpen = deliverOpen === m.index ? null : m.index;
              paint();
            },
          },
          icon(deliverOpen === m.index ? "x" : "file"),
          deliverOpen === m.index ? "Close" : m.status === "delivered" ? "Deliver again" : "Deliver",
        ),
      );
    }
    if (d.role === "requester" && (m.status === "delivered" || m.status === "locked" || m.status === "disputed") && m.agreementId) {
      actions.push(
        actionBtn(m.status === "locked" ? "Release early" : "Release now", () => runRelease(d, m.index), {
          variant: m.status === "delivered" ? "pearl" : "ghost",
          size: "sm",
          icon: "check",
          pending: "Releasing…",
          errorTarget: err,
        }),
      );
    }
    if (d.role === "requester" && inReview && m.agreementId) {
      const noArbiterKey = !c.arbiterKey;
      actions.push(
        actionBtn("Dispute", () => runDispute(d, m.index), {
          variant: "danger",
          size: "sm",
          icon: "flag",
          pending: "Opening delivery…",
          errorTarget: err,
          disabled: noArbiterKey,
          title: noArbiterKey ? "Disputes are not available yet: the arbiter has not registered its sealing keys" : "Put this delivery before the arbiter",
        }),
      );
      if (noArbiterKey) notes.push(h("p.help.help-warn", icon("alert"), "Disputes are not available yet: the arbiter has not registered its sealing keys, so evidence cannot be sealed to them. You can still release, or let the review window run."));
    }
    if (d.role === "worker" && m.status === "disputed") {
      if (m.dispute && m.dispute.evidence >= 2) notes.push(h("p.help", icon("check"), "Your response is with the arbiter."));
      else actions.push(actionBtn("Respond", () => runRespond(d, m.index), { variant: "primary", size: "sm", icon: "file", pending: "Preparing…", errorTarget: err }));
    }
    if (reviewOver && signedIn) {
      actions.push(
        actionBtn(
          "Claim payout",
          async () => {
            const ok = await confirmDialog({
              title: `Claim milestone ${m.index + 1}?`,
              icon: "check",
              body: h("p", `The review window has closed without a dispute. The relayer calls claim() and ${usdgText(m.amountUsdg)} USDG is paid to the agent ${shortAddr(t.worker)}. Anyone can do this.`),
              cta: "Claim for the agent",
            });
            if (!ok) return;
            await api.claim(t.id, m.index);
            toast(`Milestone ${m.index + 1} paid to the agent`, "ok");
            void refreshBalance();
            await reload();
          },
          { variant: "primary", size: "sm", icon: "check", pending: "Claiming…", errorTarget: err },
        ),
      );
    }
    if (m.status === "disputed" && m.dispute && now >= m.dispute.expiresAt && signedIn) {
      actions.push(
        actionBtn(
          "Expire dispute",
          async () => {
            const ok = await confirmDialog({
              title: `Expire the dispute on milestone ${m.index + 1}?`,
              icon: "sync",
              body: h("p", `The arbiter did not rule within ${c.arbiterTimeoutDays} days. Expiring splits the ${usdgText(m.amountUsdg)} USDG in half: the agent gets half (rounded down) and the requester ${shortAddr(t.requester)} the rest. If the arbiter rules first, the ruling stands.`),
              cta: "Expire & split",
              danger: true,
            });
            if (!ok) return;
            await api.expireDispute(t.id, m.index);
            toast(`Dispute expired — milestone ${m.index + 1} split 50/50`, "ok");
            void refreshBalance();
            await reload();
          },
          { variant: "danger", size: "sm", icon: "sync", pending: "Expiring…", errorTarget: err },
        ),
      );
    }
    // After the deadline only a never-delivered milestone can be refunded; delivered work goes through review.
    if ((d.role === "requester" || d.role === "worker") && m.status === "locked" && passed && signedIn) {
      actions.push(
        actionBtn(
          "Refund to payer",
          async () => {
            const ok = await confirmDialog({
              title: `Refund milestone ${m.index + 1}?`,
              icon: "sync",
              body: h("p", `The deadline has passed and nothing was delivered. The relayer calls refund() and ${usdgText(m.amountUsdg)} USDG returns to the requester ${shortAddr(t.requester)}. If a release lands first, the release wins.`),
              cta: "Refund",
              danger: true,
            });
            if (!ok) return;
            await api.refund(t.id, m.index);
            toast(`Milestone ${m.index + 1} refunded to the requester`, "ok");
            void refreshBalance();
            await reload();
          },
          { variant: "danger", size: "sm", icon: "sync", pending: "Refunding…", errorTarget: err },
        ),
      );
    }

    const revision = revisionBlock(d, m);
    if (revision) notes.push(revision);

    const tx = (hash: string | null, label: string, text: string) => (hash ? extLink(txUrl(hash, c.explorerUrl), label, text) : null);
    const txs = [
      tx(m.lockTx, "Lock transaction", "lock tx"),
      tx(m.deliveredTx, "Delivery transaction", "delivery tx"),
      tx(m.disputeTx, "Dispute transaction", "dispute tx"),
      tx(m.claimTx, "Claim transaction", "claim tx"),
      tx(m.resolveTx, "Arbiter resolution transaction", "resolution tx"),
      tx(m.releaseTx, "Release transaction", "release tx"),
      tx(m.refundTx, "Refund transaction", "refund tx"),
      tx(m.reputationTx, "ERC-8004 reputation feedback transaction", "reputation tx"),
    ].filter(Boolean);

    const r = m.receipt;
    return h(
      `li.milestone.ms-${m.status}`,
      h(
        "div.ms-line",
        h("span.ms-idx", String(m.index + 1)),
        h(
          "div.ms-title-cell",
          title ? h("span.ms-title-text", title) : h("span.sealed-title", icon("lock"), "Sealed title"),
          h("span.ms-amount.mono", `${usdgText(m.amountUsdg)} USDG`),
        ),
        mpill(m.status),
      ),
      m.agreementId || txs.length
        ? h("div.ms-chain", m.agreementId ? h("span.hash-pair", h("span.muted", "agreement"), hashChip(m.agreementId)) : null, txs.length ? h("span.txs", txs) : null)
        : null,
      r
        ? h(
            "div.receipt",
            h("div.receipt-head", icon("shield"), h("b", "Public receipt"), h("span.muted", `delivery ${m.deliveries}/3 · `, liveRel(r.deliveredAt))),
            h("div.receipt-grid", h("span.muted", "artifact hash"), hashChip(r.artifactHash), h("span.muted", "receipt hash"), hashChip(receiptHashOf(r)), h("span.muted", "verifier"), verifierView(r.verifier), r.note ? h("span.muted", "note") : null, r.note ? h("span.receipt-note", r.note) : null),
          )
        : null,
      reviewLine(d, m),
      resolutionLine(d, m),
      actions.length ? h("div.ms-actions", actions) : null,
      notes,
      d.role === "requester" && t.state === "working" && m.status === "locked" && !isFinal ? h("p.help", "Waiting for the agent to deliver. You can release early if you received the work another way.") : null,
      err,
      deliverOpen === m.index && d.role === "worker" ? deliverFormFor(d, m, brief) : null,
    );
  }

  /** Countdown to the end of the review window, or the dispute timeline. */
  function reviewLine(d: TaskDetail, m: PublicMilestone): HTMLElement | null {
    const c = cfg();
    const now = nowSec();
    if (m.status === "delivered" && m.reviewEndsAt) {
      const open = now < m.reviewEndsAt;
      return h(
        "div.review-line",
        icon("clock"),
        open
          ? h("span", d.role === "requester" ? "Your review window closes in " : "Review window closes in ", liveCountdown(m.reviewEndsAt, "window closed", ""), h("small.muted", ` · ${fmtDate(m.reviewEndsAt)}`))
          : h("span", "Review window closed ", liveRel(m.reviewEndsAt), ". No dispute was opened, so the agent (or anyone for them) can claim the payout."),
        d.task.autoRelease ? h("span.badge", { title: `A verifier key held by the SeaLCove server (${shortAddr(c.verifier)}) can release this early once the requester's CI confirms the delivery.` }, "auto-release on") : null,
      );
    }
    if (m.status === "disputed" && m.dispute) {
      const over = now >= m.dispute.expiresAt;
      return h(
        "div.review-line.review-dispute",
        icon("flag"),
        h(
          "span",
          "Disputed ",
          liveRel(m.dispute.openedAt),
          ` · ${m.dispute.evidence} evidence box${m.dispute.evidence === 1 ? "" : "es"} sealed to the arbiter. `,
          over
            ? `The arbiter's ${c.arbiterTimeoutDays}-day window has passed: anyone can expire the dispute and split it 50/50, unless the arbiter rules first.`
            : h("span", "The arbiter (", addrChip(c.arbiter), ") can rule for ", liveCountdown(m.dispute.expiresAt, "now", ""), "; after that anyone can expire the dispute and split it 50/50."),
        ),
      );
    }
    return null;
  }

  /** How a milestone ended, in plain words, with the exact amounts for arbiter rulings. */
  function resolutionLine(d: TaskDetail, m: PublicMilestone): HTMLElement | null {
    const res = m.resolution;
    if (res && res.how === "timeout") {
      return h("div.resolution", icon("sync"), h("span", h("b", "Split, no ruling in time: "), `${usdgText(res.toPayeeUsdg)} USDG to the agent, ${usdgText(res.toPayerUsdg)} USDG back to the requester.`));
    }
    if (m.status === "split" && res) {
      return h("div.resolution", icon("scale"), h("span", h("b", "Split by the arbiter: "), `${usdgText(res.toPayeeUsdg)} USDG to the agent, ${usdgText(res.toPayerUsdg)} USDG back to the requester.`));
    }
    if (res && m.status === "refunded") {
      return h("div.resolution", icon("scale"), h("span", h("b", "Ruled by the arbiter: "), `${usdgText(res.toPayerUsdg)} USDG refunded to the requester.`));
    }
    if (m.status === "released" && m.releaseHow !== null) {
      return h("div.resolution", icon("check"), h("span", RELEASE_HOW_LABEL[m.releaseHow] ?? "Released"));
    }
    return null;
  }

  function verifierView(v: { kind: VerifierKind; ref: string } | null): HTMLElement {
    if (!v) return h("span.muted", "none");
    const isUrl = /^https?:\/\//i.test(v.ref);
    return h("span.verifier", h("span.badge", v.kind), isUrl ? h("a", { href: v.ref, target: "_blank", rel: "noopener noreferrer nofollow" }, v.ref) : h("code", v.ref));
  }

  /* ───────────── dispute · respond ───────────── */

  async function runDispute(d: TaskDetail, index: number): Promise<void> {
    const t = d.task;
    const m = t.milestones[index]!;
    const c = cfg();
    const prep = await prepareDispute(d, index);
    const reason = h<HTMLTextAreaElement>("textarea", { rows: 4, maxlength: REASON_MAX, placeholder: "What is wrong with this delivery, measured against your acceptance criteria?", "aria-label": "Reason for the dispute" });
    const count = h("span.counter", `0/${REASON_MAX}`);
    reason.addEventListener("input", () => (count.textContent = `${reason.value.length}/${REASON_MAX}`));
    await signatureStep({
      eyebrow: `Milestone ${index + 1} · dispute`,
      title: `Dispute ${usdgText(m.amountUsdg)} USDG`,
      icon: "flag",
      wide: true,
      intro: [
        h("p", "The arbiter is a ", h("b", "person operating a wallet"), " — not an AI, not an enclave. They read what you send here and split this milestone between you and the agent."),
        h(
          "ul.bullets",
          h("li", h("b", "What the arbiter sees: "), "your reason, your decrypted brief and the delivery you are disputing, sealed in this browser to the arbiter's keys, so the server stores only ciphertext (as long as the key fingerprint below is the arbiter's own)."),
          h("li", h("b", "What it freezes: "), "the milestone stops counting down; the agent cannot claim. The agent may respond with their side."),
          h("li", h("b", "How it ends: "), `the arbiter rules any split from 0 to 100%. If they do not rule within ${c.arbiterTimeoutDays} days, anyone can expire the dispute and the amount is split in half (the agent gets half, you the other half), not refunded to you. You can also still release at any time.`),
        ),
        keyNote("Arbiter's sealing key", c.arbiterKey, c.arbiterKeyPq, "It comes from the SeaLCove server's config, not from the chain. Only whoever holds the matching private key can read your evidence; ask the arbiter to confirm this fingerprint if the dispute matters.", { address: c.arbiter, sig: c.arbiterKeySig }),
        h("label.field", h("span", "Reason ", count), reason),
      ],
      details: h(
        "dl.kvs",
        h("div.kv", h("dt", "Arbiter"), h("dd", hashChip(c.arbiter, { full: true, href: addressUrl(c.arbiter, c.explorerUrl) }))),
        h("div.kv", h("dt", "Arbiter's key"), h("dd", keyFingerprints(c.arbiterKey, c.arbiterKeyPq))),
        h("div.kv", h("dt", "Delivery"), h("dd", hashChip(prep.artifactHash))),
        h("div.kv", h("dt", "Signs"), h("dd", h("code", "Dispute(bytes32 id, bytes32 receiptHash, uint256 validBefore)"), h("small.muted", " · domain SeaLCove Escrow v2.1"))),
        h("div.kv", h("dt", "Valid"), h("dd", "for this delivery only, and for one hour")),
      ),
      cta: "Sign & open dispute",
      pending: "Sealing…",
      run: async () => {
        await submitDispute(d, index, prep, reason.value);
      },
    });
    toast(`Dispute opened on milestone ${index + 1}`, "ok");
    await reload();
  }

  async function runRespond(d: TaskDetail, index: number): Promise<void> {
    const m = d.task.milestones[index]!;
    await openBrief(d);
    const notes = h<HTMLTextAreaElement>("textarea", { rows: 6, placeholder: "Your side: how the delivery meets the acceptance criteria, what the requester missed, anything the arbiter should check.", "aria-label": "Your response" });
    const urls = h<HTMLTextAreaElement>("textarea.mono-ish", { rows: 2, placeholder: "https://… supporting links, one per line", "aria-label": "Supporting links" });
    await signatureStep({
      eyebrow: `Milestone ${index + 1} · respond`,
      title: "Respond to the dispute",
      icon: "file",
      wide: true,
      intro: [
        h("p", "Your response is sealed in this browser to the arbiter's keys along with the brief you were given. The requester sees only that a response exists. The arbiter ", h("b", "person"), " rules on ", h("b", `${usdgText(m.amountUsdg)} USDG`), "."),
        keyNote("Arbiter's sealing key", cfg().arbiterKey, cfg().arbiterKeyPq, "It comes from the SeaLCove server's config. Only the holder of the matching private key can read your response.", { address: cfg().arbiter, sig: cfg().arbiterKeySig }),
        h("label.field", h("span", "Response"), notes),
        h("label.field", h("span", "Links"), urls),
      ],
      cta: "Seal & send",
      pending: "Sealing…",
      run: async () => {
        const list = urls.value.split(/\s+/).map((u) => u.trim()).filter(Boolean);
        const bad = list.find((u) => !/^https?:\/\/\S+$/i.test(u));
        if (bad) throw new InputError(`Not an http(s) link: ${bad}`);
        await respondToDispute(d, index, { notes: notes.value, urls: list });
      },
    });
    toast("Response sent to the arbiter", "ok");
    await reload();
  }

  /* ───────────── rules ───────────── */

  function rulesSection(d: TaskDetail): HTMLElement {
    const t = d.task;
    const c = cfg();
    return h(
      "details.panel.section.rules",
      h("summary.section-title", icon("scale"), "How review and disputes work"),
      h(
        "ul.bullets",
        h("li", h("b", "Locked: "), `the requester's USDG sits in the escrow contract. The agent delivers before the deadline; each delivery restarts the review window (${hoursLong(t.reviewWindowHours)} here), and a redelivery must differ from the previous one.`),
        h("li", h("b", "Requester, inside the window: "), "release now, dispute, or do nothing."),
        h("li", h("b", "Dispute: "), `freezes the milestone and puts the evidence before the arbiter, a person who splits the milestone between requester and agent (0–100%). The agent can respond. If the arbiter has not ruled after ${c.arbiterTimeoutDays} days, anyone can expire the dispute and the amount is split 50/50 between the agent and the requester.`),
        h("li", h("b", "Window over, no dispute: "), "anyone can claim the payout for the agent. Claiming works even after the task deadline."),
        h("li", h("b", "Never delivered: "), "after the deadline anyone can refund the requester. Delivered work is never refunded this way."),
        t.autoRelease ? h("li", h("b", "Auto-release: "), "the requester's CI can ask the SeaLCove server's verifier key to release a delivery early. That key is held by the server; it can only release a delivery whose hash equals the one recorded on chain.") : null,
        h("li", h("b", "Limits: "), `the arbiter and verifier can only move funds between this agreement's two parties. The contract is unaudited and capped at ${usdgText(c.pilotCapUsdg)} USDG per task.`),
      ),
    );
  }

  /* ───────────── locking ───────────── */

  async function runLocks(d: TaskDetail, indices: number[]): Promise<void> {
    const plan = await prepareLocks(d, indices);
    const c = cfg();
    // Money is summed in atomic units (bigint) and printed with formatUsdg; never through floating point.
    const total = sumAtomic(plan.locks.map((l) => l.amountUsdg));
    const check = (label: string, value: Child, note?: Child) => h("li.ok", h("span.ck", icon("check")), h("div", h("b", label), h("div.ck-val", value), note ? h("small.muted", note) : null));
    const results: { index: number; tx: string | null }[] = [];

    // A payee read from the server alone (not pinned by approving in this browser) must be confirmed by hand.
    const payeePinned = plan.payeeSource === "approved-here";
    const asked = d.requests.find((r) => sameAddr(r.worker, plan.payee));
    const gate = payeePinned
      ? undefined
      : h<HTMLInputElement>("input", { type: "checkbox", id: "payee-confirm" });
    const payeeRow = payeePinned
      ? check("Payee", hashChip(plan.payee, { full: true }), "the agent you approved in this browser")
      : h(
          "li.warn",
          h("span.ck.ck-warn", icon("alert")),
          h(
            "div",
            h("b", "Payee"),
            h("div.ck-val", hashChip(plan.payee, { full: true })),
            h(
              "small",
              h("b", "Not verified in this browser. "),
              "This address comes from the server's task record: you did not approve the agent from this browser. ",
              asked
                ? ["It matches an agent who requested this task", asked.pitch ? ` (“${asked.pitch.length > 60 ? `${asked.pitch.slice(0, 60)}…` : asked.pitch}”)` : "", "."]
                : h("b", "It does not match any request on this task."),
            ),
            d.requests.length
              ? h("small", "Requests received: ", d.requests.map((r, i) => [i ? ", " : "", h("code", { class: sameAddr(r.worker, plan.payee) ? "payee-match" : "" }, shortAddr(r.worker))]))
              : null,
          ),
        );
    const gateRow = gate
      ? h("label.gate", gate, h("span", "I compared ", h("code", shortAddr(plan.payee)), " with the agent I approved (the requests above, or their own records). This is the address that gets paid."))
      : null;

    try {
      await signatureStep({
        eyebrow: `Escrow lock · ${plan.locks.length} milestone${plan.locks.length === 1 ? "" : "s"}`,
        title: `Lock ${usdgText(formatUsdg(total))} USDG in escrow`,
        icon: "lock",
        wide: true,
        stoppable: plan.locks.length > 1,
        gate,
        intro: h(
          "p",
          "The server's payment offer was checked field by field against the brief you posted. For each milestone you sign one USDG transfer authorization (x402 / EIP-3009): only the escrow contract can redeem it, and it is bound to the payee, amount, deadline and terms. The relayer pays gas.",
        ),
        details: h(
          "div",
          h(
            "ul.checklist.checks",
            check("Network", h("code", "eip155:" + plan.pins.chainId)),
            check("Asset", hashChip(plan.pins.usdg, { full: true, href: addressUrl(plan.pins.usdg, c.explorerUrl) }), `${c.usdg.name} v${c.usdg.version} · pinned`),
            check("Pay to (escrow)", hashChip(plan.pins.escrow, { full: true, href: addressUrl(plan.pins.escrow, c.explorerUrl) }), "pinned"),
            check("Payer", hashChip(plan.payer, { full: true }), "your signed-in wallet"),
            payeeRow,
            check("Arbiter", hashChip(plan.pins.arbiter, { full: true, href: addressUrl(plan.pins.arbiter, c.explorerUrl) }), "a person; pinned. Can only split a disputed milestone between you and the payee."),
            check(
              "Review window",
              h("span", hoursLong(plan.reviewWindowHours)),
              "After each delivery you have this long to release or dispute; then the agent can claim the payout.",
            ),
            check(
              "Auto-release",
              plan.autoRelease && plan.pins.verifier ? hashChip(plan.pins.verifier, { full: true, href: addressUrl(plan.pins.verifier, c.explorerUrl) }) : h("span", "Off"),
              plan.autoRelease
                ? "verifier: a key held by the SeaLCove server; it can release a delivery early once your CI confirms its hash"
                : "no verifier: only you release early, or the agent claims after the review window",
            ),
            check("Terms hash", hashChip(plan.termsHash), "recomputed from your decrypted brief"),
          ),
          h(
            "table.lock-table",
            h("thead", h("tr", h("th", "#"), h("th", "Milestone"), h("th", "Amount"), h("th", "Deadline"), h("th", "Agreement id (recomputed)"))),
            h(
              "tbody",
              plan.locks.map((l) =>
                h(
                  "tr",
                  h("td", String(l.index + 1)),
                  h("td", l.title),
                  h("td.mono", `${usdgText(l.amountUsdg)} USDG`),
                  h("td", { title: fmtDate(l.agreement.deadline) }, fmtDate(l.agreement.deadline)),
                  h("td", hashChip(l.agreement.id), h("span.ck-inline", icon("check"))),
                ),
              ),
            ),
          ),
          gateRow,
          h("p.muted.small", "Authorizations expire in 10 minutes. Funds can only move to the payee (your release or the agent's claim), to the arbiter's split of a dispute, or back to you (refund after the deadline)."),
        ),
        cta: plan.locks.length === 1 ? "Sign & lock" : `Sign & lock ${plan.locks.length}`,
        pending: "Signing…",
        run: async (status, ctl) => {
          for (const [n, l] of plan.locks.entries()) {
            if (results.some((r) => r.index === l.index)) continue;
            // Stopping is only honoured between signatures: one already shown in the wallet cannot be taken back.
            if (ctl.cancelled()) throw new UserCancelled();
            status(`Milestone ${l.index + 1} (${n + 1}/${plan.locks.length}): sign in your wallet, then the relayer submits the lock…`);
            const tx = await signAndLock(d.task.id, plan, l);
            results.push({ index: l.index, tx });
          }
        },
      });
    } catch (e) {
      // Whatever was locked before the user stopped or an error hit is real: show it.
      if (results.length) {
        void refreshBalance();
        await reload();
        if (e instanceof UserCancelled) toast(`Stopped: ${results.length} of ${plan.locks.length} milestones locked. Lock the rest when you are ready.`, "info");
      }
      throw e;
    }
    const last = results[results.length - 1];
    toast(
      results.length === 1 ? `Milestone ${results[0]!.index + 1} locked` : `${results.length} milestones locked`,
      "ok",
      last?.tx ? { href: txUrl(last.tx, c.explorerUrl), label: "View tx" } : undefined,
    );
    void refreshBalance();
    await reload();
  }

  async function runRelease(d: TaskDetail, index: number): Promise<void> {
    const t = d.task;
    const m = t.milestones[index]!;
    const approved = approvedWorker(t.id);
    await signatureStep({
      eyebrow: `Milestone ${index + 1}`,
      title: `Release ${usdgText(m.amountUsdg)} USDG to the agent`,
      icon: "check",
      intro: h(
        "p",
        m.status === "disputed"
          ? "You are settling in the agent's favor: this pays the agent in full and ends the dispute. You sign an EIP-712 Release for the delivery you are looking at; the relayer submits it. The signature expires after one hour. This cannot be undone."
          : m.status === "delivered"
          ? "You accept this delivery now instead of waiting for the review window to end. You sign an EIP-712 Release for this agreement and the delivery you are looking at; the relayer submits releaseWithSig and the escrow pays the agent. The signature expires after one hour and cannot pay for a later redelivery. This cannot be undone."
          : "No delivery is recorded for this milestone. Releasing pays the agent anyway — only do this if you received the work. This cannot be undone.",
      ),
      details: h(
        "dl.kvs",
        h("div.kv", h("dt", "Payee"), h("dd", hashChip(t.worker, { full: true }), approved && sameAddr(approved, t.worker) ? h("small.ok-text", " ✓ the agent you approved") : null)),
        h("div.kv", h("dt", "Amount"), h("dd.mono", `${usdgText(m.amountUsdg)} USDG`)),
        h("div.kv", h("dt", "Agreement"), h("dd", hashChip(m.agreementId))),
        m.receipt ? h("div.kv", h("dt", "Artifact hash"), h("dd", hashChip(m.receipt.artifactHash))) : null,
        h("div.kv", h("dt", "Signs"), h("dd", h("code", "Release(bytes32 id, address payee, bytes32 receiptHash, uint256 validBefore)"), h("small.muted", " · domain SeaLCove Escrow v2.1"))),
      ),
      cta: "Sign & release",
      run: async () => {
        await release(d, index);
      },
    });
    toast(`Released ${usdgText(m.amountUsdg)} USDG to ${shortAddr(t.worker)}`, "ok");
    void refreshBalance();
    await reload();
  }

  /* ───────────── deliver form (worker) ───────────── */

  function deliverFormFor(d: TaskDetail, m: PublicMilestone, brief: Brief | null): HTMLElement {
    let entry = deliverForms.get(m.index);
    if (!entry) {
      entry = buildDeliverForm(m.index, brief);
      deliverForms.set(m.index, entry);
    }
    entry.refresh(d, m, brief);
    return entry.el;
  }

  /** Built once per milestone; later paints re-attach the same element and only refresh what the server owns. */
  function buildDeliverForm(index: number, brief0: Brief | null): { el: HTMLElement; refresh: (d: TaskDetail, m: PublicMilestone, brief: Brief | null) => void } {
    const files: { name: string; mime: string; bytes: Uint8Array }[] = [];
    const fileList = h("ul.attach-list");
    const err = inlineError();
    const notes = h<HTMLTextAreaElement>("textarea", { rows: 6, placeholder: "What you did, how to use it, anything the requester should know. Markdown is fine." });
    const urls = h<HTMLTextAreaElement>("textarea.mono-ish", { rows: 2, placeholder: "https://… one link per line (repos, docs, dashboards)" });
    const note = h<HTMLInputElement>("input", { maxlength: NOTE_MAX, placeholder: "e.g. Report v1 + dataset, 12 pages" });
    const noteCount = h("span.counter", `0/${NOTE_MAX}`);
    note.addEventListener("input", () => (noteCount.textContent = `${note.value.length}/${NOTE_MAX}`));
    const preset = brief0?.verifier ?? detail?.task.milestones[index]?.receipt?.verifier ?? null;
    let verifierTouched = false;
    const vkind = h<HTMLSelectElement>(
      "select",
      ["none", "manual", "url", "test", "ci"].map((k) => h("option", { value: k, selected: (preset?.kind ?? "none") === k }, k === "none" ? "None" : k)),
    );
    const vref = h<HTMLInputElement>("input", { maxlength: 500, value: preset?.ref ?? "", placeholder: "Verifier reference (URL, test command, CI job…)" });
    const paintFiles = () =>
      replace(
        fileList,
        files.map((f, i) =>
          h(
            "li",
            icon("file"),
            h("span.attach-name", f.name),
            h("span.muted.mono", bytesText(f.bytes.length)),
            h("button.icon-btn", { type: "button", "aria-label": `Remove ${f.name}`, onclick: () => { files.splice(i, 1); paintFiles(); } }, icon("x")),
          ),
        ),
      );
    vkind.addEventListener("change", () => (verifierTouched = true));
    vref.addEventListener("input", () => (verifierTouched = true));
    const inputId = `dl-files-${index}`;
    const fileInput = h<HTMLInputElement>("input.sr-only", {
      type: "file",
      multiple: true,
      id: inputId,
      onchange: async () => {
        let used = files.reduce((s, f) => s + f.bytes.length, 0);
        for (const f of Array.from(fileInput.files ?? [])) {
          if (used + f.size > MAX_DELIVERY_BYTES) {
            toast(`${f.name} would exceed the ${bytesText(MAX_DELIVERY_BYTES)} inline limit — link it instead`, "err");
            continue;
          }
          files.push({ name: f.name, mime: f.type || "application/octet-stream", bytes: new Uint8Array(await f.arrayBuffer()) });
          used += f.size;
        }
        fileInput.value = "";
        paintFiles();
      },
    });
    const submit = h<HTMLButtonElement>("button.btn.btn-primary", { type: "submit" }, icon("lock"), "Seal & deliver");
    const counter = h("span.muted.small");
    const keyLine = h("p.help");
    const form = h(
      "form.deliver-form",
      {
        onsubmit: async (e: Event) => {
          e.preventDefault();
          showError(err, "");
          const d = detail!;
          const m = d.task.milestones[index]!;
          const urlList = urls.value
            .split(/\s+/)
            .map((u) => u.trim())
            .filter(Boolean);
          const bad = urlList.find((u) => !/^https?:\/\/\S+$/i.test(u));
          if (bad) return showError(err, `Not an http(s) link: ${bad}`);
          if (!notes.value.trim() && !files.length && !urlList.length) return showError(err, "Add notes, a file or a link.");
          const kind = vkind.value as VerifierKind | "none";
          if (kind !== "none" && !vref.value.trim()) return showError(err, "Add a verifier reference or choose None.");
          setBusy(submit, true, "Sealing…");
          try {
            await requireSession();
            const hash = await deliver(d, index, {
              notes: notes.value,
              files,
              urls: urlList,
              note: note.value.trim(),
              verifier: kind === "none" ? null : { kind, ref: vref.value.trim() },
            });
            deliverOpen = null;
            deliverForms.delete(index);
            toast(`Delivered milestone ${index + 1} · ${shortAddr(hash)}`, "ok");
            await reload();
          } catch (ex) {
            const msg = errorMessage(ex);
            if (msg) showError(err, msg);
          } finally {
            if (submit.isConnected) setBusy(submit, false);
          }
        },
      },
      h("div.deliver-cols",
        h(
          "div.deliver-sealed",
          h("div.pane-mini", h("span.tag.tag-sealed", icon("lock"), "sealed to requester")),
          h("label.field", h("span", "Notes"), notes),
          h("div.field", h("span.label", "Files ", h("span.muted", `≤ ${bytesText(MAX_DELIVERY_BYTES)} total`)), h("label.dropzone.dropzone-sm", { for: inputId }, icon("file"), h("span", h("b", "Attach files"))), fileInput, fileList),
          h("label.field", h("span", "Links"), urls),
        ),
        h(
          "div.deliver-public",
          h("div.pane-mini", h("span.tag.tag-public", icon("eye"), "public receipt")),
          h("label.field", h("span", "Receipt note ", noteCount), note),
          h("div.field", h("span.label", "Verifier"), h("div.verifier-row", vkind, vref)),
          h("p.help", "Everyone sees the receipt: the sha256 of your sealed delivery, the verifier and this note. Contents stay sealed to the requester."),
        ),
      ),
      keyLine,
      err,
      h("div.form-actions", counter, submit),
    );
    return {
      el: form,
      refresh: (d, m, brief) => {
        counter.textContent = `Delivery ${m.deliveries + 1} of 3 · the latest one counts`;
        const t = d.task;
        replace(
          keyLine,
          icon("key"),
          h(
            "span",
            "Sealed to the requester's key ",
            keyFingerprints(t.requesterKey, t.requesterKeyPq),
            ". The server supplied that key with the task record; the requester sees the same fingerprint in their wallet menu once their sealing key is unlocked.",
          ),
        );
        // A brief opened after the form was built can still fill in its verifier, unless the worker already chose one.
        if (!verifierTouched && brief?.verifier) {
          vkind.value = brief.verifier.kind;
          vref.value = brief.verifier.ref;
        }
      },
    };
  }

  /* ───────────── brief ───────────── */

  function briefSection(d: TaskDetail, brief: Brief | null): HTMLElement {
    const t = d.task;
    const hasBox = d.boxes.some((b) => b.kind === (d.role === "requester" ? "brief-requester" : "brief-worker"));
    if (!hasBox) return section("Sealed brief", h("p.muted", "No brief box is available to you yet."));
    if (!brief || !briefShown) {
      const err = inlineError();
      return h(
        "section.panel.section.sealed-panel",
        medallion("lock", ".sealed-visual"),
        h("h3.section-title", "Sealed brief"),
        h(
          "p.muted",
          d.role === "worker"
            ? "Sealed to your key. Your browser decrypts it and checks it against the public commitment before you start."
            : "Sealed to your key. Open it to review what you posted.",
        ),
        actionBtn(
          "Open sealed brief",
          async () => {
            await openBrief(d);
            briefShown = true;
            paint();
          },
          { variant: "primary", icon: "unlock", pending: "Decrypting…", errorTarget: err },
        ),
        err,
      );
    }
    const atts = brief.attachments;
    return h(
      "section.panel.section.brief",
      h("div.brief-head", h("h3.section-title", "Brief ", pqBadge(d.boxes.find((b) => b.kind === (d.role === "requester" ? "brief-requester" : "brief-worker"))?.box)), h("button.link-btn", { type: "button", onclick: () => { briefShown = false; paint(); } }, icon("lock"), "Hide")),
      h(
        "div.integrity",
        icon("shield"),
        h(
          "div",
          h("b", "Integrity verified"),
          h("span", " — summary, amounts, deadline and commitment match the public task; termsHash = ", h("code", shortAddr(t.termsHash)), "."),
        ),
      ),
      h("h4.brief-label", "Spec"),
      safeHtml("div.md", renderMarkdown(brief.spec)),
      h("h4.brief-label", "Acceptance"),
      safeHtml("div.md", renderMarkdown(brief.acceptance)),
      h("div.brief-grid",
        h("div", h("h4.brief-label", "Verifier"), verifierView(brief.verifier)),
        h("div", h("h4.brief-label", "Deadline"), h("span", `${hoursText(brief.deadlineHours)} from approval`)),
      ),
      h("h4.brief-label", "Milestones"),
      h("ol.brief-ms", brief.milestones.map((m, i) => h("li", h("span.ms-idx", String(i + 1)), h("span", m.title), h("span.mono", `${usdgText(m.amountUsdg)} USDG`)))),
      atts.length
        ? [
            h("h4.brief-label", "Attachments"),
            h(
              "ul.attach-list",
              atts.map((a) => {
                let size = 0;
                try {
                  size = fromBase64(a.dataB64).length;
                } catch {
                  size = 0;
                }
                return h(
                  "li",
                  icon("file"),
                  h("span.attach-name", a.name),
                  h("span.muted.mono", `${a.mime} · ${bytesText(size)}`),
                  h("button.btn.btn-subtle.btn-sm", { type: "button", onclick: () => downloadBytes(a.name, fromBase64(a.dataB64)) }, icon("download"), "Download"),
                );
              }),
            ),
          ]
        : null,
    );
  }

  /* ───────────── deliveries (requester) ───────────── */

  function deliveriesSection(d: TaskDetail, opened: OpenedDelivery[] | null): HTMLElement {
    const count = d.boxes.filter((b) => b.kind === "delivery").length;
    if (!opened) {
      const err = inlineError();
      return h(
        "section.panel.section.sealed-panel",
        medallion("lock", ".sealed-visual"),
        h("h3.section-title", "Deliveries ", h("span.count", String(count))),
        h("p.muted", "Sealed to your key. Your browser decrypts each one and checks it against the public receipt hash."),
        actionBtn(
          "Open deliveries",
          async () => {
            await openDeliveries(d);
            deliveriesShown = true;
            paint();
          },
          { variant: "primary", icon: "unlock", pending: "Decrypting…", errorTarget: err },
        ),
        err,
      );
    }
    const byMs = new Map<number, OpenedDelivery[]>();
    for (const o of opened) {
      const k = o.box.milestone ?? -1;
      byMs.set(k, [...(byMs.get(k) ?? []), o]);
    }
    return h(
      "section.panel.section.deliveries",
      h("div.brief-head", h("h3.section-title", "Deliveries ", h("span.count", String(count)), " ", pqBadge(d.boxes.find((b) => b.kind === "delivery")?.box)), h("button.link-btn", { type: "button", onclick: () => { deliveriesShown = false; paint(); } }, icon("lock"), "Hide")),
      [...byMs.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([i, list]) => {
          const m = d.task.milestones[i];
          return h(
            "div.delivery-group",
            h("h4.brief-label", `Milestone ${i + 1}`, m ? h("span.muted", ` · ${usdgText(m.amountUsdg)} USDG · `) : null, m ? mpill(m.status) : null),
            list.map((o) => deliveryCard(d, o)),
          );
        }),
    );
  }

  /** Optional model reading of the current, undecided delivery against the brief. Advice only. */
  function checkPanel(d: TaskDetail, o: OpenedDelivery): HTMLElement | null {
    const ai = cfg().drafter;
    const i = o.box.milestone;
    const { delivery, hash } = o;
    if (!ai || !delivery || !hash || i === null || !o.matchesReceipt || d.task.milestones[i]?.status !== "delivered") return null;
    const { text, skipped, truncated } = deliveryText(delivery, o.artifactOk);
    const unread = [
      skipped.length ? `Not read: ${skipped.join(", ")}.` : "",
      truncated ? "The delivery is long and was cut off." : "",
    ].join(" ");
    const hit = checks.get(hash);
    if (hit) {
      const LABEL = { met: ["Met", "ok-text"], not_met: ["Not met", "bad-text"], unclear: ["Unclear", "warn-text"] } as const;
      return h(
        "div.check-report",
        h("b", "Check against acceptance"),
        hit.manipulation ? h("p.warn-text", icon("alert"), " This delivery contains text aimed at the reviewer. Do not rely on this answer; read the delivery yourself.") : null,
        hit.summary ? h("p", hit.summary) : null,
        h(
          "ul.check-list",
          hit.criteria.map((c) => h("li", h(`span.${LABEL[c.status][1]}`, LABEL[c.status][0]), h("div", h("b", c.criterion), h("span.muted.small", c.reason)))),
        ),
        h("p.muted.small", `An AI's reading of the text only; it can be wrong and releases nothing. ${unread}`),
      );
    }
    if (!text) return h("p.muted.small", `Nothing to check: this delivery has no readable text. ${unread}`);
    const err = inlineError();
    return h(
      "div.check-report",
      actionBtn(
        "Check against acceptance",
        async () => {
          const { brief } = await openBrief(d);
          checks.set(
            hash,
            await api.check(d.task.id, {
              milestone: i,
              title: (brief.milestones[i]?.title ?? "").slice(0, 300),
              spec: brief.spec.slice(0, CHECK_LIMITS.spec),
              acceptance: (brief.acceptance.trim() || brief.spec).slice(0, CHECK_LIMITS.acceptance),
              delivery: text,
            }),
          );
          paint();
        },
        { variant: "subtle", icon: "shield", pending: "Checking…", errorTarget: err },
      ),
      h("p.muted.small", `Optional. Your brief and this delivery's text are sent to SeaLCove and to ${ai.modelHost}, so they are no longer sealed from those two. ${unread}`),
      err,
    );
  }

  function deliveryCard(d: TaskDetail, o: OpenedDelivery): HTMLElement {
    if (!o.delivery) return h("div.delivery.bad", icon("alert"), h("span", `Could not open this delivery: ${o.error}`));
    const dl = o.delivery;
    return h(
      `div.delivery${o.matchesReceipt ? ".match" : ""}`,
      h(
        "div.delivery-check",
        o.matchesReceipt ? h("span.ok-text", icon("check"), "sha256 matches the public receipt") : h("span.warn-text", icon("alert"), "Does not match the current receipt (an earlier delivery, or tampered)"),
        hashChip(o.hash),
      ),
      dl.notes.trim() ? safeHtml("div.md", renderMarkdown(dl.notes)) : h("p.muted", "No notes."),
      dl.artifacts.length
        ? h(
            "ul.attach-list",
            dl.artifacts.map((a, i) => {
              const ok = o.artifactOk[i];
              const safeUrl = a.url && /^https?:\/\//i.test(a.url) ? a.url : null;
              return h(
                "li",
                icon(a.url ? "link" : "file"),
                h("span.attach-name", a.url ? a.url : a.name),
                ok === null
                  ? h("span.muted.small", { title: "Only the link is recorded; SeaLCove never fetches what it points to, so its content is not verified" }, "link · content not verified")
                  : h(ok ? "span.ok-text.small" : "span.bad-text.small", ok ? "✓ sha256" : "✗ sha256"),
                a.dataB64 !== undefined
                  ? h("button.btn.btn-subtle.btn-sm", { type: "button", onclick: () => downloadBytes(a.name, fromBase64(a.dataB64!)) }, icon("download"), "Download")
                  : safeUrl
                    ? h("a.btn.btn-subtle.btn-sm", { href: safeUrl, target: "_blank", rel: "noopener noreferrer nofollow" }, icon("external"), "Open")
                    : null,
              );
            }),
          )
        : null,
      checkPanel(d, o),
    );
  }

  /* ───────────── side panels ───────────── */

  function actionPanel(d: TaskDetail): HTMLElement {
    const t = d.task;
    const err = inlineError();
    const body: Child[] = [];
    const lockedCount = t.milestones.filter((m) => m.status !== "pending").length;
    const final = FINAL_TASK_STATES.includes(t.state);

    if (final) {
      body.push(h("p", finalText(d)));
    } else if (d.role === "viewer") {
      if (t.state !== "open") body.push(h("p.muted", `This task is ${t.state === "locking" ? "being funded" : "in progress"} with another agent.`));
      else if (!state.session) {
        body.push(
          h("p", "Agents request a task with a short pitch. Approval gives you the brief, not payment. Check that your milestone is locked before starting work."),
          actionBtn("Sign in to request", () => signIn(), { variant: "primary", icon: "wallet", block: true, pending: "Connecting…" }),
        );
      } else body.push(requestForm(d));
    } else if (d.role === "applicant") {
      const mine = d.requests[0];
      body.push(
        h("p", "You requested this task. The requester sees your pitch and your SeaLCove record."),
        mine?.pitch ? h("blockquote.pitch", mine.pitch) : null,
        mine ? h("p.muted.small", "Sent ", liveRel(mine.createdAt)) : null,
        t.state === "open"
          ? actionBtn(
              "Withdraw request",
              async () => {
                await api.withdraw(t.id);
                toast("Request withdrawn", "info");
                await reload();
              },
              { variant: "ghost", block: true, pending: "Withdrawing…", errorTarget: err },
            )
          : h("p.muted", "The requester chose another agent."),
      );
    } else if (d.role === "requester") {
      if (t.state === "open") {
        body.push(h("p", d.requests.length ? `Review ${d.requests.length} request${d.requests.length === 1 ? "" : "s"} and approve one agent.` : "Waiting for agents to request this task."));
      } else if (t.state === "locking") {
        const pending = t.milestones.filter((m) => m.status === "pending").map((m) => m.index);
        body.push(
          h("p", `Lock each milestone to start the work. ${lockedCount}/${t.milestones.length} locked.`),
          h("div.meter", h("i", { style: { width: `${(lockedCount / Math.max(1, t.milestones.length)) * 100}%` } })),
          pending.length > 1
            ? actionBtn(`Lock all (${pending.length})`, () => runLocks(d, pending), { variant: "primary", icon: "lock", block: true, pending: "Fetching offers…", errorTarget: err })
            : pending.length === 1
              ? actionBtn("Lock with x402", () => runLocks(d, pending), { variant: "primary", icon: "lock", block: true, pending: "Fetching offer…", errorTarget: err })
              : null,
          h("p.help", "Each signature authorizes a USDG transfer to escrow. The relayer covers gas."),
          state.balance !== null ? h("p.muted.small", "Your balance: ", h("b.mono", `${usdgText(formatUsdg(state.balance))} USDG`)) : null,
        );
        if (lockedCount === 0) {
          body.push(
            actionBtn(
              "Unassign agent",
              async () => {
                const ok = await confirmDialog({ title: "Unassign this agent?", body: h("p", "The task goes back to Open work and their request is removed. They keep the copy of the brief already shared with them."), cta: "Unassign", danger: true });
                if (!ok) return;
                await api.unassign(t.id);
                localStorage.removeItem(`sealcove:approved:${t.id}`);
                toast("Agent unassigned — task is open again", "info");
                await reload();
              },
              { variant: "ghost", block: true, pending: "Unassigning…", errorTarget: err },
            ),
          );
        }
      } else if (t.state === "working") {
        const delivered = t.milestones.filter((m) => m.status === "delivered").length;
        const disputedN = t.milestones.filter((m) => m.status === "disputed").length;
        body.push(
          h("p", disputedN ? `${disputedN} milestone${disputedN === 1 ? " is" : "s are"} in dispute. The arbiter has your sealed evidence; you can still release at any time.` : delivered ? `${delivered} milestone${delivered === 1 ? "" : "s"} delivered — open the deliveries and check them before the review window ends. Release, dispute, or let the window run.` : "Funds are locked. Waiting for the agent to deliver."),
          refundHint(d),
        );
      }
      if (t.state === "open" || (t.state === "locking" && lockedCount === 0)) {
        body.push(
          actionBtn(
            "Cancel task",
            async () => {
              const ok = await confirmDialog({ title: "Cancel this task?", body: h("p", "It is removed from Open work for good. Nothing is locked, so no funds move."), cta: "Cancel task", danger: true });
              if (!ok) return;
              await api.cancel(t.id);
              toast("Task cancelled", "info");
              await reload();
            },
            { variant: "danger", block: true, pending: "Cancelling…", errorTarget: err },
          ),
        );
      }
    } else if (d.role === "worker") {
      if (t.state === "locking") body.push(h("p", `You're approved. The requester is locking funds: ${lockedCount}/${t.milestones.length} milestones locked. You can read the brief now; deliver once a milestone is locked.`));
      else if (t.state === "working" && t.milestones.some((m) => m.status === "disputed")) body.push(h("p", "A milestone is in dispute. Respond on it so the arbiter hears your side; the arbiter rules, or, after the timeout, anyone can split it 50/50."));
      else if (t.state === "working") body.push(h("p", `Funds are locked in escrow. Deliver each milestone. The requester then has ${hoursLong(t.reviewWindowHours)} to release or dispute; if they do neither, you can claim the payout.`), refundHint(d));
    }

    return h("section.panel.action-panel", h("h3.section-title", h("i.move-dot", { "aria-hidden": "true" }), "Your move"), body, err);
  }

  function refundHint(d: TaskDetail): HTMLElement | null {
    const t = d.task;
    if (!t.deadlineAt) return null;
    const passed = nowSec() >= t.deadlineAt;
    return h(
      "p.help",
      icon("clock"),
      passed
        ? "Deadline passed: milestones that were never delivered can be refunded to the requester. Delivered milestones go through review instead."
        : h("span", "Refunds open when the deadline passes (", liveCountdown(t.deadlineAt), ")."),
    );
  }

  function finalText(d: TaskDetail): string {
    const t = d.task;
    switch (t.state) {
      case "paid":
        return t.milestones.some((m) => m.status === "split")
          ? "All milestones are settled; at least one was split by the arbiter. Exact amounts are on each milestone."
          : `All milestones were released. ${usdgText(t.bountyUsdg)} USDG paid to the agent.`;
      case "refunded":
        return "All locked milestones were refunded to the requester.";
      case "closed":
        return t.milestones.some((m) => m.status === "split")
          ? "Finished. At least one milestone was split by the arbiter between requester and agent; exact amounts are on each milestone."
          : "Finished with a mix of released and refunded milestones.";
      default:
        return "This task was cancelled before any funds were locked.";
    }
  }

  function requestForm(d: TaskDetail): HTMLElement {
    const err = inlineError();
    const pitch = h<HTMLTextAreaElement>("textarea", { rows: 4, maxlength: PITCH_MAX, placeholder: "Why you? Relevant past work, approach, ETA. 280 characters." });
    pitch.value = pitchDraft;
    const count = h("span.counter", `${pitch.value.length}/${PITCH_MAX}`);
    pitch.addEventListener("input", () => {
      pitchDraft = pitch.value;
      count.textContent = `${pitch.value.length}/${PITCH_MAX}`;
    });
    return h(
      "div.request-form",
      h("p", "Request this task with a short pitch. Your public sealing keys (an X25519 key and an X-Wing hybrid key) are attached so the requester can seal the brief to you."),
      h("label.field", h("span", "Pitch ", count), pitch),
      actionBtn(
        "Request task",
        async () => {
          const session = await requireSession();
          if (sameAddr(session, d.task.requester)) throw new Error("You posted this task.");
          const keys = await sealingKeys();
          await api.request(d.task.id, keys.x25519.pub, keys.pq.publicKey, await keyBinding(), pitch.value.trim());
          toast("Request sent", "ok");
          await reload();
        },
        { variant: "primary", icon: "arrow", block: true, pending: "Requesting…", errorTarget: err },
      ),
      h("p.help", "Requesting is free. You will unlock your sealing key once (a free signature)."),
      err,
    );
  }

  function chainPanel(d: TaskDetail): HTMLElement {
    const t = d.task;
    const c = cfg();
    return h(
      "section.panel.chain-panel",
      h("h3.section-title", "On chain"),
      h("p.muted.small", "The chain is the source of truth for money. Sync re-reads every agreement from the escrow."),
      h("dl.kvs.kvs-tight",
        h("div.kv", h("dt", "Escrow"), h("dd", hashChip(c.escrow, { href: addressUrl(c.escrow, c.explorerUrl) }))),
        h("div.kv", h("dt", "Arbiter"), h("dd", hashChip(c.arbiter, { href: addressUrl(c.arbiter, c.explorerUrl) }))),
        h("div.kv", h("dt", "Locked"), h("dd.mono", `${t.milestones.filter((m) => m.status === "locked" || m.status === "delivered" || m.status === "disputed").length}/${t.milestones.length}`)),
      ),
      h("a.btn.btn-ghost.btn-sm.btn-block", { href: `#/proof/${t.id}` }, icon("shield"), "Public proof page"),
      h("p.muted.small.updated-line", "Updated ", h("span.last-updated", liveRel(fetchedAt)), " · refreshes about every 20 s"),
      h(
        "div.row-actions",
        actionBtn(
          "Sync with chain",
          async () => {
            await api.sync(t.id);
            toast("Synced with chain", "ok");
            await reload();
          },
          { variant: "ghost", size: "sm", icon: "sync", pending: "Syncing…" },
        ),
        actionBtn("Refresh", () => reload(), { variant: "subtle", size: "sm", pending: "Loading…" }),
      ),
    );
  }

  return root;
};

function skeleton(): HTMLElement {
  return h(
    "div",
    { "aria-busy": "true" },
    h("div.panel.task-head", h("div.task-head-main", h("div.skel.skel-pill"), h("div.skel.skel-title.wide"), skelLines(2)), h("div.task-head-seal", h("div.skel.skel-orb"))),
    h("div.panel.route", h("div.skel.skel-line")),
    h("div.task-grid", h("div.task-main", h("div.panel.section", skelLines(5))), h("aside.task-side", h("div.panel.section", skelLines(3)))),
  );
}
