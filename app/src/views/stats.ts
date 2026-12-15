import type { Stats, TeamFilter } from "@sealcove/core";
import { h, replace } from "../dom.ts";
import { api, type Metrics } from "../api.ts";
import { usdgText } from "../format.ts";
import { cfg } from "../state.ts";
import { emptyState, errorState, extLink, liveRel, skelLines } from "../ui.ts";
import { icon } from "../icons.ts";
import { bigStat, pageHead } from "../components.ts";
import { currentTeamFilter, rememberTeamFilter, teamBadge, teamControl, teamEnabled } from "../team.ts";
import { teamActivityExists } from "../team-model.ts";
import type { View } from "../router.ts";

export const statsView: View = (_p, ctx) => {
  const body = h("div.page-body", h("div.panel.section", skelLines(6)));
  let team: TeamFilter = currentTeamFilter();
  if (teamEnabled()) rememberTeamFilter(team);
  let gen = 0;
  const teamBar = teamControl(team, (next) => {
    team = next;
    replace(body, h("div.panel.section", skelLines(6)));
    void load();
  });
  const load = async () => {
    const mine = ++gen;
    const filter = team;
    try {
      const [s, mx] = await Promise.all([api.stats(filter), api.metrics().catch(() => null)]);
      if (ctx.signal.aborted || mine !== gen) return;
      const t = s.tasks;
      const total = Math.max(1, t.posted);
      const bar = (n: number, cls: string) => h(`i.${cls}`, { style: { width: `${(n / total) * 100}%` }, title: String(n) });
      replace(
        body,
        filter === "include" ? null : h("p.note", icon("info"), ` The figures on this page show ${filter === "only" ? "team tests only" : "activity without team tests"}, except Review and disputes, which count all activity.`),
        h("h2.group-title", "Escrow activity"),
        h(
          "div.stat-grid",
          bigStat("Locked now", usdgText(s.money.lockedUsdg), "USDG"),
          bigStat("Paid to agents", usdgText(s.money.paidUsdg), "USDG"),
          bigStat("Refunded", usdgText(s.money.refundedUsdg), "USDG"),
          bigStat("Avg. funded task", usdgText(s.money.averageTaskUsdg), "USDG"),
        ),
        h("h2.group-title", "Task status"),
        h(
          "div.panel.section",
          h(
            "div.state-bar",
            { "aria-hidden": "true" },
            bar(t.open, "s-open"),
            bar(t.working, "s-working"),
            bar(t.paid, "s-paid"),
            bar(t.refunded, "s-refunded"),
            bar(t.cancelled, "s-cancelled"),
          ),
          h(
            "dl.state-legend",
            legend("Posted", t.posted, ""),
            legend("Open", t.open, "s-open"),
            legend("Working", t.working, "s-working"),
            legend("Paid", t.paid, "s-paid"),
            legend("Refunded", t.refunded, "s-refunded"),
            legend("Cancelled", t.cancelled, "s-cancelled"),
          ),
          h("p.muted.small", "Posted includes tasks still being funded and tasks that closed with a mix of releases and refunds."),
        ),
        h(
          "div.stat-grid",
          bigStat("Requesters", String(s.people.requesters)),
          bigStat("Funded agents", String(s.people.agents)),
          bigStat("Median lock → first release", s.speed.medianLockToFirstReleaseHours === null ? "—" : s.speed.medianLockToFirstReleaseHours.toFixed(1), s.speed.medianLockToFirstReleaseHours === null ? undefined : "hours"),
        ),
        teamSummary(s),
        ...(mx ? v2Metrics(mx) : []),
        h("h2.group-title", "Recent payouts"),
        h(
          "section.panel.section",
          s.recentPayouts.length
            ? h(
                "ul.feed",
                s.recentPayouts.map((p) =>
                  h("li", h("span.feed-amt.mono", `+${usdgText(p.usdg)} USDG`), h("a", { href: `#/task/${p.taskId}` }, h("code", p.taskId), ` · m${p.milestone + 1}`), p.teamTest ? teamBadge() : null, liveRel(p.at), extLink(p.txUrl, "Payout transaction")),
                ),
              )
            : emptyState({ icon: "spark", title: filter === "only" ? "No team-test payouts yet" : "No payouts yet", body: "Released milestones show up here with their transaction." }),
        ),
      );
    } catch (e) {
      if (!ctx.signal.aborted) replace(body, errorState(e, () => void load()));
    }
  };
  void load();
  return h(
    "div.page",
    pageHead("Live pilot", ["Market ", h("em", "stats")], `Task records and recorded settlements, cached for up to 30 seconds. Pilot cap ${usdgText(cfg().pilotCapUsdg)} USDG per task.`),
    teamBar,
    body,
  );
};

/** What part of all activity is team testing: always about all activity, whichever filter is chosen. */
function teamSummary(s: Stats): HTMLElement | null {
  if (!teamEnabled() || !teamActivityExists(s)) return null;
  const t = s.teamTest;
  return h(
    "section.team-summary",
    { "aria-label": "Team tests" },
    h("h2.group-title", "Team tests ", teamBadge()),
    h(
      "div.stat-grid",
      bigStat("Team-test tasks", String(t.tasks.posted)),
      bigStat("Paid team tests", String(t.tasks.paid)),
      bigStat("Paid on team tests", usdgText(t.paidUsdg), "USDG"),
      bigStat("Agents paid on team tests", String(t.agentsPaid)),
    ),
    h("p.muted.small", "These are included in the figures for All activity and left out of Without team tests."),
  );
}

function legend(label: string, n: number, cls: string): HTMLElement {
  return h("div", h("dt", cls ? h(`i.sw.${cls}`) : null, label), h("dd.mono", String(n)));
}

const hrs = (v: number | null): string => (v === null ? "—" : v < 10 ? v.toFixed(1) : String(Math.round(v)));

function v2Metrics(m: Metrics): HTMLElement[] {
  const d = m.disputes;
  return [
    h("h2.group-title", "Review and disputes"),
    h(
      "div.stat-grid",
      bigStat("Disputes opened", String(d.opened)),
      bigStat("Open now", String(d.open)),
      bigStat("Ruled by the arbiter", String(d.byArbiter)),
      bigStat("Expired (split 50/50)", String(d.expired)),
      bigStat("Split rulings", String(d.splits)),
    ),
    h(
      "div.panel.section",
      h("h3.section-title", "How milestones were paid"),
      h(
        "dl.state-legend",
        legend("Requester released", m.releases.byPayer, ""),
        legend("Claimed after window", m.releases.byClaim, ""),
        legend("Auto-released (CI)", m.releases.byAttestation, ""),
        legend("Arbiter, in full", m.releases.byArbiter, ""),
        legend("Full to agent", d.fullToWorker, ""),
        legend("Full to requester", d.fullToRequester, ""),
      ),
      h("p.muted.small", "The arbiter is a person operating a wallet. Auto-release uses a key held by the SeaLCove server."),
    ),
    h(
      "div.stat-grid",
      bigStat("Median lock → release", hrs(m.timing.medianLockToReleaseHours), m.timing.medianLockToReleaseHours === null ? undefined : "hours"),
      bigStat("Median delivery → release", hrs(m.timing.medianDeliveryToReleaseHours), m.timing.medianDeliveryToReleaseHours === null ? undefined : "hours"),
      bigStat("Median dispute → ruling", hrs(m.timing.medianDisputeToResolutionHours), m.timing.medianDisputeToResolutionHours === null ? undefined : "hours"),
      bigStat("Reputation entries written", m.reputation.enabled ? String(m.reputation.written) : "off"),
    ),
  ];
}
