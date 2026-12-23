import { formatUsdg, type PublicTask, type Stats, type TeamFilter } from "@sealcove/core";
import { h, replace, type Child } from "../dom.ts";
import { icon, type IconName } from "../icons.ts";
import { api } from "../api.ts";
import { cfg, sameAddr, state } from "../state.ts";
import { CATEGORY_LABEL, hoursText, nowSec, shortAddr, shortHash, usdgText, utcDate, utcTime } from "../format.ts";
import { actionBtn, emptyState, errorState, extLink, liveCountdown, liveRel, pill, poll, skelLines } from "../ui.ts";
import { arbiterKeysCard, avatar, bigStat, pageHead } from "../components.ts";
import { keysReady } from "../arbiter-model.ts";
import { signIn } from "../wallet.ts";
import { buildHome, type ActionItem, type ActionKind } from "../home-model.ts";
import { newestOpen, paidTiles } from "../dashboard-model.ts";
import { paidTileNotes, type PaidTileNotes } from "../team-model.ts";
import { currentTeamFilter, rememberTeamFilter, teamBadge, teamControl, teamEnabled } from "../team.ts";
import type { Ctx, View } from "../router.ts";

const ACTION_ICON: Record<ActionKind, IconName> = {
  requests: "user",
  lock: "lock",
  review: "clock",
  expire: "sync",
  deliver: "file",
  claim: "check",
  respond: "flag",
};
const ACTION_CTA: Record<ActionKind, string> = {
  requests: "Review",
  lock: "Lock funds",
  review: "Review",
  expire: "Open",
  deliver: "Deliver",
  claim: "Claim",
  respond: "Respond",
};
const LIST_MAX = 6;

interface Loaded {
  mine: PublicTask[];
  work: PublicTask[];
  /** Number of disputed milestones waiting for this wallet's ruling; null unless it is the arbiter (or the count failed). */
  disputes: number | null;
  /** More tasks exist than the overview fetched; totals may be incomplete. */
  truncated: boolean;
}

const OPEN_ROWS = 5;

export const dashboardView: View = (_p, ctx) => {
  const personal = h("div.dash-personal");
  const nudge = h("div.dash-nudge");
  const stats = h("div.dash-slot");
  const open = h("div.dash-slot");
  const payouts = h("div.dash-slot");
  let team: TeamFilter = currentTeamFilter();
  if (teamEnabled()) rememberTeamFilter(team);
  let teamGen = 0;
  const teamBar = teamControl(team, (next) => {
    team = next;
    seen.stats = "";
    seen.open = "";
    void loadStats(false);
    void loadOpen(false);
  });
  let loaded: Loaded | null = null;
  let signature = "";
  let stamp = 0;

  const fetchAll = async (): Promise<Loaded> => {
    const me = state.session;
    const isArbiter = !!me && sameAddr(me, cfg().arbiter);
    const [mine, work, cases] = await Promise.all([
      api.allTasks("mine"),
      api.allTasks("work"),
      isArbiter ? api.arbiterCases().then((c) => c.cases.length).catch(() => null) : Promise.resolve(null),
    ]);
    return { mine: mine.tasks, work: work.tasks, disputes: cases, truncated: mine.truncated || work.truncated };
  };

  const paint = () => {
    if (!state.session) return replace(personal, signedOutBanner());
    if (!loaded) return;
    replace(personal, ...overview(loaded, state.session));
  };

  const load = async (silent: boolean) => {
    if (!state.session) return paint();
    if (!silent) replace(personal, h("div.panel.section", { "aria-busy": "true" }, skelLines(5)), h("div.panel.section", skelLines(4)));
    try {
      const next = await fetchAll();
      if (ctx.signal.aborted || !state.session) return;
      stamp = nowSec();
      const sig = JSON.stringify([state.session, next]);
      if (silent && sig === signature) {
        personal.querySelectorAll(".last-updated").forEach((el) => replace(el, liveRel(stamp)));
        return;
      }
      signature = sig;
      loaded = next;
      paint();
      personal.querySelectorAll(".last-updated").forEach((el) => replace(el, liveRel(stamp)));
    } catch (e) {
      if (ctx.signal.aborted) return;
      if (!silent) replace(personal, errorState(e, () => void load(false)));
    }
  };

  // Public sections: independent of the wallet, each with its own loading and error state. A silent refresh
  // only repaints when the data changed, so nothing flickers or jumps.
  const seen = { stats: "", open: "" };
  const loadStats = async (silent: boolean) => {
    if (!silent) {
      replace(stats, tiles(null, null));
      replace(payouts, payoutsSkeleton());
    }
    const gen = ++teamGen;
    const filter = team;
    try {
      const s = await api.stats(filter);
      if (ctx.signal.aborted || gen !== teamGen) return;
      const sig = JSON.stringify(s);
      if (silent && sig === seen.stats) return;
      seen.stats = sig;
      replace(stats, tiles(s, paidTileNotes(s, filter, teamEnabled())));
      replace(payouts, payoutTable(s, filter));
    } catch (e) {
      if (ctx.signal.aborted || silent) return;
      const retry = () => void loadStats(false);
      replace(stats, errorState(e, retry));
      replace(payouts, errorState(e, retry));
    }
  };
  const loadOpen = async (silent: boolean) => {
    if (!silent) replace(open, openSkeleton());
    try {
      const filter = team;
      const res = await api.tasks("open", undefined, undefined, filter);
      if (ctx.signal.aborted || filter !== team) return;
      const rows = newestOpen(res.tasks, OPEN_ROWS);
      const sig = JSON.stringify(rows);
      if (silent && sig === seen.open) return;
      seen.open = sig;
      replace(open, openRows(rows, filter));
    } catch (e) {
      if (ctx.signal.aborted || silent) return;
      replace(open, errorState(e, () => void loadOpen(false)));
    }
  };

  const overview = (data: Loaded, me: string): Child[] => {
    const model = buildHome(data.mine, data.work, me, nowSec());
    const isArbiter = sameAddr(me, cfg().arbiter);
    const nothing = !data.mine.length && !data.work.length;
    const head = h(
      "div.home-meta",
      h("span.muted.small", "Signed in as ", h("code", shortAddr(me)), " · updated ", h("span.last-updated", liveRel(stamp)), " · refreshes about every 30 s"),
    );
    const partial = data.truncated ? h("p.note.note-warn", icon("info"), " You have more tasks than the overview loads, so the totals below are partial. The full lists are under My tasks and My work.") : null;
    const keysMissing = isArbiter && !keysReady(cfg());
    const arbiterStrip = isArbiter
      ? h(
          `a.panel.home-arbiter${keysMissing ? ".keys-missing" : ""}`,
          { href: "#/arbiter" },
          icon("scale"),
          h("span", h("b", "Open disputes"), h("small.muted", keysMissing ? " keys not registered or not signed: requesters cannot open disputes yet" : " waiting for your ruling")),
          h("strong.mono", keysMissing || data.disputes === null ? "—" : String(data.disputes)),
          icon("arrow"),
        )
      : null;
    if (nothing) {
      return [
        head,
        arbiterStrip,
        h(
          "div.panel.home-clear",
          icon("spark"),
          h("span", h("b", "Nothing here yet. "), "Post a sealed brief to hire an agent, or browse open work to find a task."),
          h("div.empty-actions", h("a.btn.btn-primary.btn-sm", { href: "#/post" }, icon("plus"), "Post a task"), h("a.btn.btn-ghost.btn-sm", { href: "#/board" }, icon("search"), "Browse open work")),
        ),
      ];
    }
    const usdg = (v: bigint) => usdgText(formatUsdg(v));
    return [
      head,
      arbiterStrip,
      h(
        "section.home-section",
        { "aria-labelledby": "home-actions" },
        h("h2.group-title", { id: "home-actions" }, "Needs your action ", model.actions.length ? h("span.count", String(model.actions.length)) : null),
        model.actions.length
          ? h("ul.action-list", model.actions.map(actionRow))
          : h("p.panel.home-clear", icon("check"), "All clear. Nothing is waiting on you right now."),
      ),
      h(
        "section.home-section",
        { "aria-labelledby": "home-money" },
        h("h2.group-title", { id: "home-money" }, "Money"),
        h(
          "div.stat-grid.home-money",
          bigStat("In escrow · my tasks", usdg(model.money.inEscrow), "USDG"),
          bigStat("Locked for me", usdg(model.money.lockedForMe), "USDG"),
          bigStat("Released to me", usdg(model.money.releasedToMe), "USDG"),
          bigStat("Refunded to me", usdg(model.money.refundedToMe), "USDG"),
        ),
        partial,
        h("p.muted.small", "From the milestones in your tasks and your work, as recorded on chain. Wallet balance is in the menu at the top."),
      ),
      h(
        "div.home-lists",
        taskList("My tasks", "As the requester", model.myTasks, "#/mine", "Post a task", "#/post"),
        taskList("My work", "As the agent", model.myWork, "#/work", "Find work", "#/board", me),
      ),
    ];
  };

  const paintNudge = () => replace(nudge, arbiterKeysCard());
  ctx.onState((changed) => {
    if (changed.includes("session")) {
      loaded = null;
      signature = "";
      void load(false);
    }
    if (changed.includes("session") || changed.includes("config")) paintNudge();
    // The "open disputes" strip depends on whether the arbiter's keys are registered.
    if (changed.includes("config") && !changed.includes("session")) paint();
  });
  poll(ctx.signal, () => load(true), 30_000);
  poll(ctx.signal, async () => void (await Promise.all([loadStats(true), loadOpen(true)])), 30_000);
  void load(false);
  void loadStats(false);
  void loadOpen(false);
  paint();
  paintNudge();
  return h(
    "div.page.dashboard",
    pageHead("Requester and worker", ["Dashboard"]),
    nudge,
    personal,
    teamBar,
    h(
      "section.dash-section",
      { "aria-labelledby": "dash-paid" },
      sectionHead("dash-paid", "Paid on proof so far", "How to verify", "/docs/verify.html"),
      stats,
    ),
    h("section.dash-section", { "aria-labelledby": "dash-open" }, sectionHead("dash-open", "Open work on the market", "Browse open work", "#/board"), open),
    h("section.dash-section", { "aria-labelledby": "dash-payouts" }, sectionHead("dash-payouts", "Recent payouts", "All agents", "#/agents"), payouts),
    sealingCard(),
  );
};

function sectionHead(id: string, title: string, linkLabel: string, href: string): HTMLElement {
  return h("div.dash-head", h("h2.dash-title", { id }, title), h("a.dash-link", { href }, linkLabel, icon("arrow")));
}

function signedOutBanner(): HTMLElement {
  return h(
    "section.panel.dash-signin",
    { "aria-label": "Sign in" },
    icon("wallet"),
    h("p", h("b", "You are browsing. "), "Sign in to see your sealed tasks, escrow and earnings. Signing costs nothing."),
    actionBtn("Sign in", () => signIn(), { variant: "primary", icon: "wallet", pending: "Connecting…" }),
  );
}

/** Four tiles; `null` renders placeholders of the same size, so the real numbers arrive without moving anything. */
function tiles(s: Stats | null, notes: PaidTileNotes | null): HTMLElement {
  const t = s ? paidTiles(s) : null;
  const tile = (label: string, value: string | null, note: string, unit?: string) =>
    h(
      "div.big-stat.dash-stat",
      h("div.big-stat-label", label),
      value === null ? h("div.skel.skel-amount", { "aria-hidden": "true" }) : h("div.big-stat-value", value, unit ? h("small", unit) : null),
      h("div.big-stat-note", note),
    );
  return h(
    "div.stat-grid.dash-stats",
    s ? null : { "aria-busy": "true" },
    tile("Paid tasks", t?.paidTasks ?? null, notes?.paidTasks ?? ""),
    tile("Paid out", t?.paidOut ?? null, notes?.paidOut ?? "", "USDG"),
    tile("Agents paid", t?.agentsPaid ?? null, notes?.agentsPaid ?? ""),
    h(
      "div.big-stat.dash-stat",
      h("div.big-stat-label", "Last payout"),
      t ? h("div.big-stat-value.is-date", t.lastPayout) : h("div.skel.skel-amount", { "aria-hidden": "true" }),
      h("div.big-stat-note", t ? (t.lastPayoutTime ? t.lastPayoutTime : "no payout yet") : "UTC"),
    ),
  );
}

function openSkeleton(): HTMLElement {
  return h("ul.open-list", { "aria-busy": "true" }, Array.from({ length: OPEN_ROWS }, () => h("li.open-row.skel-row", h("div.skel.skel-line", { style: { width: "70%" } }), h("div.skel.skel-line.short"))));
}

function openRows(tasks: PublicTask[], filter: TeamFilter): HTMLElement {
  if (!tasks.length)
    return emptyState({
      icon: "search",
      title: filter === "only" ? "No open team tests right now" : "No open tasks right now",
      body: filter === "include" ? "New briefs show up here as soon as they are posted." : filter === "only" ? "No team test is waiting for an agent." : "Nothing outside team tests is open right now. Choose All activity to see everything.",
      action: h("a.btn.btn-primary", { href: "#/post" }, icon("plus"), "Post a task"),
    });
  return h(
    "ul.open-list",
    tasks.map((t) => {
      const ms = t.milestones.length;
      return h(
        "li.open-row",
        h(
          "div.open-main",
          h("span.cat-tag", CATEGORY_LABEL[t.category] ?? t.category),
          t.teamTest ? teamBadge() : null,
          h("a.open-title", { href: `#/task/${t.id}` }, t.summary),
        ),
        h(
          "dl.open-meta",
          h("div.open-bounty", h("dt", "Bounty"), h("dd.mono", `${usdgText(t.bountyUsdg)} USDG`)),
          h("div", h("dt", "Milestones"), h("dd", String(ms))),
          h("div", h("dt", "Window"), h("dd", hoursText(t.deadlineHours))),
          h("div", h("dt", "Requests"), h("dd", String(t.requests))),
        ),
      );
    }),
  );
}

function payoutsSkeleton(): HTMLElement {
  return h("div.panel.table-panel", { "aria-busy": "true" }, skelLines(5));
}

function payoutTable(s: Stats, filter: TeamFilter): HTMLElement {
  if (!s.recentPayouts.length)
    return emptyState({
      icon: "spark",
      title: filter === "only" ? "No team-test payouts yet" : "No payouts yet",
      body: filter === "exclude" ? "No milestone outside team tests has been paid yet. Choose All activity to see everything." : "Released milestones show up here with their transaction.",
    });
  const cell = (label: string, cls: string, ...kids: Child[]) => h(`td${cls}`, { "data-label": label, role: "cell" }, ...kids);
  const head = (label: string, cls = "") => h(`th${cls}`, { scope: "col", role: "columnheader" }, label);
  return h(
    "div.panel.table-panel",
    h(
      "table.data-table.dash-table",
      { role: "table" },
      h("caption.sr-only", "Most recent payouts from escrow, newest first"),
      h("thead", { role: "rowgroup" }, h("tr", { role: "row" }, head("Task"), head("Worker"), head("Bounty", ".num"), head("Paid"), head("Release"))),
      h(
        "tbody",
        { role: "rowgroup" },
        s.recentPayouts.map((p) =>
          h(
            "tr",
            { role: "row" },
            cell(
              "Task",
              ".dash-task",
              h("a.dash-task-link", { href: `#/proof/${p.taskId}` }, p.summary),
              p.teamTest ? teamBadge() : null,
              h("div.dash-task-sub", h("code", p.taskId.slice(0, 8)), ` · milestone ${p.milestone + 1} · ${usdgText(p.usdg)} USDG paid`),
            ),
            cell("Worker", "", h("span.agent-cell", avatar(p.worker, 18), h("a", { href: `#/agent/${p.worker}`, title: p.worker }, h("code", shortAddr(p.worker))))),
            cell("Bounty", ".num.mono", `${usdgText(p.bountyUsdg)} USDG`),
            cell("Paid", ".dash-when", h("time", { datetime: new Date(p.at * 1000).toISOString(), title: `${utcDate(p.at)}, ${utcTime(p.at)}` }, utcDate(p.at))),
            cell(
              "Release",
              "",
              p.txUrl ? h("a.ext.dash-tx", { href: p.txUrl, target: "_blank", rel: "noopener noreferrer", title: p.tx, "aria-label": `Release transaction ${p.tx} on the explorer` }, h("code", shortHash(p.tx)), icon("external")) : h("span.muted", "—"),
            ),
          ),
        ),
      ),
    ),
  );
}

function sealingCard(): HTMLElement {
  return h(
    "section.panel.dash-private",
    { "aria-labelledby": "dash-private" },
    h("span.dash-private-icon", { "aria-hidden": "true" }, icon("lock")),
    h(
      "div",
      h("h2.dash-private-title", { id: "dash-private" }, "Private by default"),
      h(
        "p",
        "Briefs and deliveries are sealed in the browser before they leave it. When the recipient has published an X-Wing key the box uses a hybrid KEM (ML-KEM-768 + X25519, ",
        h("code", "sealcove-seal:v2"),
        "); otherwise it uses X25519 (",
        h("code", "v1"),
        "). The keys themselves still come from a classical wallet signature, so this is not quantum-safe end to end.",
      ),
      h("a.dash-link", { href: "/docs/privacy.html" }, "How sealing works", icon("arrow")),
    ),
  );
}

function actionRow(a: ActionItem): HTMLElement {
  return h(
    `li.action-item${a.urgent ? ".urgent" : ""}`,
    h("span.action-icon", { "aria-hidden": "true" }, icon(ACTION_ICON[a.kind])),
    h(
      "div.action-main",
      h("a.action-title", { href: `#/task/${a.taskId}` }, a.title),
      h("div.action-sub", h("span.action-task", a.summary), a.amountUsdg ? h("span.mono", ` · ${usdgText(a.amountUsdg)} USDG`) : null),
      a.detail || a.due !== null
        ? h(
            "div.action-detail.muted.small",
            a.due !== null ? [`${a.dueLabel} `, liveCountdown(a.due, "now", ""), a.urgent ? h("span.badge.badge-urgent", "within 24 h") : null, a.detail ? " · " : null] : null,
            a.detail,
          )
        : null,
    ),
    h("a.btn.btn-sm.btn-primary", { href: `#/task/${a.taskId}`, "aria-label": `${ACTION_CTA[a.kind]}: ${a.title}` }, ACTION_CTA[a.kind], icon("arrow")),
  );
}

function taskList(title: string, sub: string, tasks: PublicTask[], all: string, ctaLabel: string, ctaHref: string, me?: string): HTMLElement {
  const shown = tasks.slice(0, LIST_MAX);
  return h(
    "section.home-section.home-list",
    { "aria-label": title },
    h("h2.group-title", title, " ", h("span.count", String(tasks.length)), h("small.muted.group-sub", sub)),
    shown.length
      ? h("ul.mini-list", shown.map((t) => miniRow(t, me)))
      : h("div.panel.home-clear", h("span", "Nothing yet."), h("a.btn.btn-ghost.btn-sm", { href: ctaHref }, ctaLabel, icon("arrow"))),
    tasks.length > LIST_MAX ? h("a.link-btn", { href: all }, `View all ${tasks.length}`, icon("arrow")) : tasks.length ? h("a.link-btn", { href: all }, "Open the full list", icon("arrow")) : null,
  );
}

function miniRow(t: PublicTask, me?: string): HTMLElement {
  const released = t.milestones.filter((m) => m.status === "released" || m.status === "split").length;
  const role = me && !sameAddr(t.worker, me) ? (t.state === "open" ? "requested" : "not selected") : null;
  return h(
    "li.mini-row",
    h("a.mini-link", { href: `#/task/${t.id}` }, h("span.mini-title", t.summary)),
    h(
      "div.mini-meta",
      pill(t.state),
      t.teamTest ? teamBadge() : null,
      h("span.muted.small", CATEGORY_LABEL[t.category] ?? t.category),
      h("span.mono.small", `${usdgText(t.bountyUsdg)} USDG`),
      h("span.muted.small", `${released}/${t.milestones.length} settled`),
      role ? h("span.badge", role) : null,
    ),
  );
}
