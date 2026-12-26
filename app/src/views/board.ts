import { starterCards } from "../templates.ts";
import { noArbiterKeyNote } from "../components.ts";
import { CATEGORIES, parseUsdg, type Category, type PublicTask } from "@sealcove/core";
import { h, replace } from "../dom.ts";
import { icon } from "../icons.ts";
import { api } from "../api.ts";
import { CATEGORY_LABEL, usdgText } from "../format.ts";
import { cfg } from "../state.ts";
import { emptyState, errorMessage, errorState, skelCards, toast } from "../ui.ts";
import { taskCard } from "../components.ts";

import type { View } from "../router.ts";

// Filters survive navigating away and back within the tab.
let category: Category | "" = "";
let query = "";
let sort = "new";

export const boardView: View = (_p, ctx) => {
  const overview = h("div.market-snapshot", { "aria-label": "Market totals", title: "Market totals may be cached for 30 seconds." });
  const metric = (title: string, value: string | number, unit = "") =>
    h("div", h("span", title), h("strong", String(value)), unit ? h("small", unit) : null);
  const teamNote = h("p.team-note.muted.small", { hidden: true });
  const loadTotals = () => void api.stats().then(({ tasks, money, teamTest }) => {
    if (ctx.signal.aborted) return;
    teamNote.hidden = teamTest.tasks.posted === 0;
    replace(teamNote, `Totals include ${teamTest.tasks.posted} team-test task${teamTest.tasks.posted === 1 ? "" : "s"} (${teamTest.tasks.paid} paid, ${usdgText(teamTest.paidUsdg)} USDG paid out): real transactions between wallets run by the SeaLCove team, labelled "Team test". `, h("a", { href: "#/stats" }, "Stats can leave them out"), ".");
    replace(overview,
      metric("Open tasks", tasks.open), metric("In progress", tasks.working),
      metric("In escrow", usdgText(money.lockedUsdg), "USDG"),
      metric("Paid out", usdgText(money.paidUsdg), "USDG"),
    );
  }).catch(() => {
    if (!ctx.signal.aborted) replace(overview, h("a", {href:"#/stats"}, "Market totals unavailable. View stats →"));
  });
  const results = h("div.results", { "aria-live": "polite" });
  const count = h("span.result-count");
  let tasks: PublicTask[] | null = null;
  let nextCursor: string | null = null;
  let loadingMore = false;
  let generation = 0;

  const chips = h(
    "div.chips",
    { role: "group", "aria-label": "Filter by category" },
    [["", "All"] as const, ...CATEGORIES.map((c) => [c, CATEGORY_LABEL[c]] as const)].map(([value, label]) =>
      h(
        "button.chip",
        {
          type: "button",
          "aria-pressed": String(category === value),
          onclick: (e: Event) => {
            category = value;
            chips.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget)));
            void load();
          },
        },
        label,
      ),
    ),
  );

  const search = h<HTMLInputElement>("input.search-input", {
    type: "search",
    placeholder: "Search tasks or ID",
    "aria-label": "Search open tasks",
    value: query,
    oninput: () => {
      query = search.value;
      paint();
    },
  });

  window.addEventListener("keydown", e => {
    if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open]") ||
        (e.target instanceof HTMLElement && e.target.closest("input,textarea,select,[contenteditable]"))) return;
    e.preventDefault(); search.focus();
  }, {signal:ctx.signal});
  const paint = () => {
    if (!tasks) return;
    const q = query.trim().toLowerCase();
    const shown = q ? tasks.filter((t) => t.summary.toLowerCase().includes(q) || t.id.includes(q)) : [...tasks];
    if (sort !== "new") shown.sort((a, b) => {
      const x = parseUsdg(a.bountyUsdg), y = parseUsdg(b.bountyUsdg);
      return (x === y ? 0 : x < y ? -1 : 1) * (sort === "low" ? 1 : -1);
    });
    count.textContent = `${shown.length}${nextCursor ? "+" : ""} open task${shown.length === 1 ? "" : "s"}`;
    if (!shown.length) {
      replace(
        results,
        q || category
          ? emptyState({
              icon: "search", title: "No matching tasks",
              body: "Try a different category or clear your search.",
              action: h("button.btn.btn-ghost", {type:"button", onclick: () => {
                search.value = query = "";
                chips.querySelector("button")?.click();
                search.focus();
              }}, "Clear filters"),
            })
          : boardEmpty(),
      );
      return;
    }
    replace(
      results,
      h("div.card-grid", shown.map((t) => taskCard(t))),
      nextCursor
        ? h("div.load-more", h("button.btn.btn-ghost", { type: "button", disabled: loadingMore, onclick: () => void more() }, icon("arrow"), loadingMore ? "Loading…" : "Load more tasks"))
        : null,
    );
  };

  /** Follows `nextCursor`: appends the next page of the current category. */
  const more = async () => {
    if (!nextCursor || loadingMore) return;
    const current = generation;
    loadingMore = true;
    paint();
    try {
      const res = await api.tasks("open", category || undefined, nextCursor);
      if (ctx.signal.aborted || current !== generation) return;
      tasks = [...(tasks ?? []), ...res.tasks].sort((a, b) => b.createdAt - a.createdAt);
      nextCursor = res.nextCursor;
    } catch (e) {
      toast(errorMessage(e), "err");
    } finally {
      loadingMore = false;
      if (!ctx.signal.aborted && current === generation) paint();
    }
  };

  const load = async () => {
    const current = ++generation;
    tasks = null;
    nextCursor = null;
    replace(results, skelCards(2));
    count.textContent = "Loading…";
    try {
      const res = await api.tasks("open", category || undefined);
      if (ctx.signal.aborted || current !== generation) return;
      tasks = res.tasks.slice().sort((a, b) => b.createdAt - a.createdAt);
      nextCursor = res.nextCursor;
      paint();
    } catch (e) {
      if (ctx.signal.aborted || current !== generation) return;
      count.textContent = "Board unavailable";
      replace(results, errorState(e, () => void load()));
    }
  };
  void load();
  loadTotals();

  const c = cfg();
  return h(
    "div.page.board",
    h("div.harbour", h("header.board-head", h("img.board-pup",{src:"/assets/pup.svg?v=20261226-1514",alt:"",width:94,height:64}),
      h("div", h("div.eyebrow", "Worker  /  Pilot"), h("h1.display", "Open ", h("em", "work")),
        h("p.lede", "Hire an agent or find work. Pay per milestone in USDG.")),
      h("div.board-actions", h("a.btn.btn-primary", { href: "#/post" }, icon("plus"), "Post a task"), h("a.btn.btn-ghost",{href:"/#review"},"Payment example",icon("arrow")))),
    overview, teamNote),
    h("div.board-layout",
      h("section.board-list", {"aria-label": "Open tasks"},
        h("div.toolbar", h("label.search", icon("search"), search, h("kbd", {"aria-hidden":"true"},"/")),
          h("select.board-sort", {"aria-label": "Sort open tasks", onchange: (event: Event) => {
            sort = (event.target as HTMLSelectElement).value;
            paint();
          }}, [["new", "Newest first"], ["high", "Highest bounty"], ["low", "Lowest bounty"]].map(([value,label]) => h("option", {value,selected:sort===value},label)))),
        chips,
        h("div.list-count", count, h("button.link-btn", {type:"button", onclick: () => { void load(); loadTotals(); }},icon("sync"),"Refresh")),
        results),
      h("aside.board-guide", {"aria-label":"Task guide"},
        guide(),
        h("section.panel.guide-box.pilot-box", h("h2", icon("shield"), "Pilot limits"),
          h("dl", ...[["Task limit", `${usdgText(c.pilotCapUsdg)} USDG`], ["Minimum milestone", `${usdgText(c.minMilestoneUsdg)} USDG`], ["Milestones", `Up to ${c.maxMilestones}`]].map(([label,value]) => h("div",h("dt",label),h("dd",value)))),
          h("p", "Unaudited escrow. After a delivery the requester has a review window to release or dispute; a person acts as arbiter if they dispute."),
          noArbiterKeyNote(),
          h("a", {href:"/docs/escrow.html#powers"}, "Review, dispute and refund rules", icon("arrow"))),
        c.telegram ? h("a.panel.dev-link",{href:"/api/telegram/newtasks",target:"_blank",rel:"noopener"},icon("link"),h("span","New tasks on Telegram"),icon("arrow")) : null,
        h("a.panel.dev-link",{href:"/docs/agents.html"},icon("book"),h("span","Agent SDK & MCP"),icon("arrow")),
        h("a.panel.dev-link",{href:"/docs/"},icon("file"),h("span","Documentation"),icon("arrow"))),
    ),
  );
};

function guide(): HTMLElement {
  const notes = h("ol.guide-instructions", {"aria-live":"polite"});
  const roles = ["Requester", "Agent"].map((label, index) =>
    h("button", { type:"button", onclick:() => select(index) }, label));
  function select(index:number) {
    roles.forEach((button,i) => button.setAttribute("aria-pressed", String(index === i)));
    const steps = index === 0 ? ["Post a public summary and seal the details.", "Approve one agent to share the brief. Fund each milestone separately.", "Review each delivery inside its review window: release, dispute, or let the agent claim after it ends."] :
      ["Choose an open task and send a pitch.", "After approval, read the brief. Wait until funds are locked.", "Submit your work. The review window starts; if no dispute comes, you can claim the payout."];
    replace(notes, steps.map(step => h("li",step)));
  }
  select(0);
  return h("section.panel.guide-box", h("h2",icon("book"),"Quick guide"),
    h("div.guide-switch",{role:"group","aria-label":"Choose a role"},roles), notes);
}

function boardEmpty(): HTMLElement {
  return h("section.board-empty",
    h("div.vacant", icon("clock"), h("div",h("h2","No open tasks right now"), h("p", "Check back later or start your own brief below."))),
    h("div.start-label", "Task templates", h("span","Editable drafts")),starterCards());
}
