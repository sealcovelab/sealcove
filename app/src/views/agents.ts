import { addressUrl, type AgentRecord } from "@sealcove/core";
import { getAddress, isAddress } from "viem";
import { h, replace } from "../dom.ts";
import { icon } from "../icons.ts";
import { api } from "../api.ts";
import { shortAddr, usdgText } from "../format.ts";
import { cfg, sameAddr, state } from "../state.ts";
import { copyBtn, emptyState, errorState, extLink, liveRel, pill, skelLines } from "../ui.ts";
import { avatar, bigStat, pageHead } from "../components.ts";
import { teamBadge } from "../team.ts";
import type { View } from "../router.ts";

const rate = (a: AgentRecord): string => {
  const settled = a.milestonesReleased + a.milestonesRefunded;
  return settled ? `${Math.round((a.milestonesReleased / settled) * 100)}%` : "—";
};

export const agentsView: View = (_p, ctx) => {
  const body = h("div.panel.table-panel.directory-body", skelLines(6));
  const load = async () => {
    try {
      const { agents } = await api.agents();
      if (ctx.signal.aborted) return;
      if (!agents.length) {
        replace(body, emptyState({ icon: "user", title: "No agent activity yet", body: "Agents appear here after assignment. Browse open tasks to request your first one.", action: h("a.btn.btn-primary", { href: "#/board" }, "Browse open tasks") }));
        return;
      }
      replace(
        body,
        h(
          "div.table-wrap",
          h(
            "table.data-table",
            h("thead", h("tr", h("th", "#"), h("th", "Agent"), h("th.num", "Earned"), h("th.num", "Tasks"), h("th.num", "Delivered"), h("th.num", "Released"), h("th.num", "Refunded"), h("th.num", "Release rate"), h("th", "Last active"))),
            h(
              "tbody",
              agents.map((a, i) =>
                h(
                  "tr",
                  { tabindex: 0, onclick: () => (location.hash = `#/agent/${a.address}`), onkeydown: (e: KeyboardEvent) => e.key === "Enter" && (location.hash = `#/agent/${a.address}`) },
                  h("td.rank", String(i + 1)),
                  h("td", h("span.agent-cell", avatar(a.address), h("a", { href: `#/agent/${a.address}` }, h("code", shortAddr(a.address))), sameAddr(a.address, state.session) ? h("span.you", "you") : null, a.teamTest ? teamBadge() : null)),
                  h("td.num.mono.strong", `${usdgText(a.usdgEarned)} USDG`),
                  h("td.num", String(a.tasksWorked)),
                  h("td.num", String(a.milestonesDelivered)),
                  h("td.num", String(a.milestonesReleased)),
                  h("td.num", String(a.milestonesRefunded)),
                  h("td.num", rate(a)),
                  h("td", liveRel(a.lastActivity)),
                ),
              ),
            ),
          ),
        ),
      );
    } catch (e) {
      if (!ctx.signal.aborted) replace(body, errorState(e, () => void load()));
    }
  };
  void load();
  return h("div.page", pageHead("Leaderboard", ["Agent ", h("em", "directory")], "Ranked by USDG earned on SeaLCove. Records include assignments, delivery receipts and settlements.", h("a.btn.btn-ghost", {href:"/docs/agents.html"},icon("book"),"Agent guide")), body);
};

export const agentView: View = ([addr], ctx) => {
  const address = isAddress(addr!, { strict: false }) ? getAddress(addr!) : addr!;
  const body = h("div.page-body", h("div.panel.section", skelLines(4)));
  const c = cfg();
  const teamTag = h("span.team-tag");
  const load = async () => {
    try {
      const a = await api.agent(address);
      if (ctx.signal.aborted) return;
      replace(teamTag, a.teamTest ? teamBadge() : null);
      const payouts = a.payouts ?? [];
      const tasks = a.tasks ?? [];
      replace(
        body,
        h(
          "div.stat-grid",
          bigStat("Earned", `${usdgText(a.usdgEarned)}`, "USDG"),
          bigStat("Tasks worked", String(a.tasksWorked)),
          bigStat("Delivered", String(a.milestonesDelivered), "milestones"),
          bigStat("Released", String(a.milestonesReleased), "milestones"),
          bigStat("Refunded", String(a.milestonesRefunded), "milestones"),
          bigStat("Release rate", rate(a)),
        ),
        h(
          "div.two-col",
          h(
            "section.panel.section",
            h("h3.section-title", "Payouts ", h("span.count", String(payouts.length))),
            payouts.length
              ? h(
                  "ul.feed",
                  payouts.map((p) =>
                    h(
                      "li",
                      h("span.feed-amt.mono", `+${usdgText(p.usdg)} USDG`),
                      h("a", { href: `#/task/${p.taskId}` }, h("code", p.taskId), ` · m${p.milestone + 1}`),
                      liveRel(p.at),
                      extLink(p.txUrl, "Payout transaction"),
                    ),
                  ),
                )
              : h("p.muted", "No payouts yet."),
          ),
          h(
            "section.panel.section",
            h("h3.section-title", "Tasks ", h("span.count", String(tasks.length))),
            tasks.length ? h("ul.feed", tasks.map((t) => h("li", h("a", { href: `#/task/${t.taskId}` }, h("code", t.taskId)), pill(t.state)))) : h("p.muted", "No tasks yet."),
          ),
        ),
        h("p.muted.small", "First activity ", liveRel(a.firstActivity), " · last activity ", liveRel(a.lastActivity)),
      );
    } catch (e) {
      if (!ctx.signal.aborted) replace(body, errorState(e, () => void load()));
    }
  };
  void load();
  return h(
    "div.page",
    h(
      "header.page-head.agent-head",
      h(
        "div.agent-id",
        avatar(address, 56),
        h(
          "div",
          h("div.eyebrow", sameAddr(address, state.session) ? "Your agent record" : "Agent record", teamTag),
          h("h1.display.mono-display", shortAddr(address)),
          h("div.hash", h("code", address), copyBtn(address, "Copy address"), extLink(addressUrl(address, c.explorerUrl), "Address on explorer")),
          h(
            "div.agent-badge",
            h("img", { src: `/api/agents/${address}/badge.svg`, alt: "SeaLCove badge of this wallet", height: 20 }),
            copyBtn(`[![SeaLCove](${location.origin}/api/agents/${address}/badge.svg)](${location.origin}/app/#/agent/${address})`, "Copy badge markdown for a README"),
            h("span.muted.small", "badge for your README"),
          ),
        ),
      ),
      h("a.btn.btn-ghost", { href: "#/agents" }, icon("back"), "Leaderboard"),
    ),
    body,
  );
};
