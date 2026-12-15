import type { FinishedPage, FinishedTask, TeamFilter } from "@sealcove/core";
import { h, replace, type Child } from "../dom.ts";
import { icon } from "../icons.ts";
import { api } from "../api.ts";
import { CATEGORY_LABEL, shortAddr, shortHash, usdgText, utcDate, utcTime } from "../format.ts";
import { actionBtn, emptyState, errorState, skelLines } from "../ui.ts";
import { avatar, pageHead } from "../components.ts";
import { currentTeamFilter, rememberTeamFilter, teamBadge, teamControl, teamEnabled } from "../team.ts";
import { appendUnique, finishedTabs, finishedTxs, resultNote, RESULT_TITLE, type FinishedFilter } from "../finished-model.ts";
import type { View } from "../router.ts";

// The filter survives navigating away and back within the tab, like the board's.
let filter: FinishedFilter = "";

export const finishedView: View = (_p, ctx) => {
  const tabs = h("div.chips.fin-tabs", { role: "group", "aria-label": "Filter by result" });
  const slot = h("div.fin-slot");
  let items: FinishedTask[] = [];
  let counts: FinishedPage["counts"] | null = null;
  let nextCursor: string | null = null;
  let generation = 0;
  let team: TeamFilter = currentTeamFilter();
  if (teamEnabled()) rememberTeamFilter(team);
  const teamBar = teamControl(team, (next) => {
    team = next;
    void load();
  });

  const paintTabs = () => {
    if (!counts) {
      replace(tabs, h("span.muted.small", { "aria-hidden": "true" }, "Loading…"));
      return;
    }
    replace(
      tabs,
      finishedTabs(counts).map((t) =>
        h(
          "button.chip",
          {
            type: "button",
            title: t.hint,
            "aria-pressed": String(filter === t.key),
            onclick: () => {
              if (filter === t.key) return;
              filter = t.key;
              void load();
            },
          },
          t.label,
          h("span.count", String(t.count)),
        ),
      ),
    );
  };

  const paintList = () => {
    if (!items.length) {
      replace(
        slot,
        filter || team !== "include"
          ? emptyState({
              icon: "check",
              title: filter ? "No tasks with this result" : team === "only" ? "No team tests have finished yet" : "No tasks have finished outside team tests",
              body: filter ? "Nothing has finished this way yet." : team === "only" ? "Team-test tasks appear here once they are paid, refunded, split or cancelled." : "Choose All activity to see every finished task, team tests included.",
              action: filter ? h("button.btn.btn-ghost", { type: "button", onclick: () => { filter = ""; void load(); } }, "Show all finished tasks") : null,
            })
          : emptyState({
              icon: "check",
              title: "Nothing has finished yet",
              body: "Tasks appear here once they are paid, refunded, split or cancelled. Open work is on the board.",
              action: h("a.btn.btn-primary", { href: "#/board" }, icon("search"), "Browse open work"),
            }),
      );
      return;
    }
    replace(
      slot,
      table(items),
      nextCursor
        ? h(
            "div.load-more",
            actionBtn(
              "Load more",
              async () => {
                const current = generation;
                const page = await api.finished(filter, nextCursor, 25, team);
                if (ctx.signal.aborted || current !== generation) return;
                items = appendUnique(items, page.items);
                counts = page.counts;
                nextCursor = page.nextCursor;
                paintTabs();
                paintList();
              },
              { variant: "ghost", icon: "arrow", pending: "Loading…" },
            ),
          )
        : null,
    );
  };

  const load = async () => {
    const current = ++generation;
    paintTabs();
    replace(slot, h("div.panel.table-panel.fin-skeleton", { "aria-busy": "true" }, skelLines(7)));
    try {
      const page = await api.finished(filter, null, 25, team);
      if (ctx.signal.aborted || current !== generation) return;
      items = page.items;
      counts = page.counts;
      nextCursor = page.nextCursor;
      paintTabs();
      paintList();
    } catch (e) {
      if (ctx.signal.aborted || current !== generation) return;
      counts = null;
      paintTabs();
      replace(slot, errorState(e, () => void load()));
    }
  };

  paintTabs();
  void load();
  return h(
    "div.page.finished",
    pageHead(
      "Worker · public",
      ["Finished ", h("em", "tasks")],
      "Tasks that left the market: paid, refunded, split by the arbiter or cancelled. Public, no sign-in. Each row opens its proof, read live from the chain.",
      h("a.btn.btn-ghost", { href: "#/board" }, icon("search"), "Open work"),
    ),
    h("section.fin-body", { "aria-label": "Finished tasks" }, teamBar, tabs, h("div.fin-live", { "aria-live": "polite" }, slot)),
  );
};

function table(items: FinishedTask[]): HTMLElement {
  const head = (label: string, cls = "") => h(`th${cls}`, { scope: "col" }, label);
  return h(
    "div.panel.table-panel.scroll-x",
    h(
      "table.card-table.fin-table",
      h("caption.sr-only", "Finished tasks, newest first: result, who was paid, amounts, when it finished and the settlement transaction"),
      h("thead", h("tr", head("Task"), head("Result"), head("Paid to"), head("Bounty", ".num"), head("Milestones", ".num"), head("Finished"), head("Transaction"))),
      h("tbody", items.map(row)),
    ),
  );
}

function row(t: FinishedTask): HTMLElement {
  const note = resultNote(t);
  const txs = finishedTxs(t);
  return h(
    "tr",
    cell("Task", ".dash-task", h("a.dash-task-link", { href: `#/proof/${t.taskId}` }, t.summary), t.teamTest ? teamBadge() : null, h("div.dash-task-sub", h("a.fin-id", { href: `#/task/${t.taskId}`, title: "Open the task page" }, h("code", t.taskId.slice(0, 8))), ` · ${CATEGORY_LABEL[t.category] ?? t.category}`)),
    cell("Result", ".fin-result", h(`span.pill.pill-${t.result}`, { title: RESULT_TITLE[t.result] }, h("i.dot"), RESULT_TITLE[t.result]), note ? h("div.fin-note", note) : null),
    cell(
      "Paid to",
      ".fin-paid",
      t.worker && t.paidUsdg !== "0"
        ? h("span.agent-cell", avatar(t.worker, 18), h("a", { href: `#/agent/${t.worker}`, title: t.worker }, h("code", shortAddr(t.worker))), h("span.mono.fin-amt", `${usdgText(t.paidUsdg)} USDG`))
        : h("span.muted", "Nobody was paid"),
    ),
    cell("Bounty", ".num.mono", `${usdgText(t.bountyUsdg)} USDG`),
    cell("Milestones", ".num", String(t.milestones)),
    cell("Finished", ".dash-when", h("time", { datetime: new Date(t.finishedAt * 1000).toISOString(), title: `${utcDate(t.finishedAt)}, ${utcTime(t.finishedAt)}` }, utcDate(t.finishedAt))),
    cell(
      "Transaction",
      ".fin-tx",
      txs.length
        ? h(
            "span.fin-txs",
            txs.map((x) =>
              h("a.ext.dash-tx", { href: x.url, target: "_blank", rel: "noopener noreferrer", title: x.hash, "aria-label": `${x.label} transaction ${x.hash} on the explorer` }, h("span.fin-tx-kind", x.label), h("code", shortHash(x.hash)), icon("external")),
            ),
          )
        : h("span.muted", "—"),
    ),
  );
}

function cell(label: string, cls: string, ...kids: Child[]): HTMLElement {
  return h(`td${cls}`, { "data-label": label }, ...kids);
}
