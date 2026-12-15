import { FINAL_TASK_STATES, type PublicTask } from "@sealcove/core";
import { h, replace } from "../dom.ts";
import { icon } from "../icons.ts";
import { api } from "../api.ts";
import { cfg, sameAddr, state } from "../state.ts";
import { usdgText } from "../format.ts";
import { actionBtn, emptyState, errorState, skelCards } from "../ui.ts";
import { pageHead, signInGate, taskCard } from "../components.ts";
import type { Ctx, View } from "../router.ts";

function listView(ctx: Ctx, o: {
  view: "mine" | "work";
  eyebrow: string;
  title: (string | Node)[];
  lede: string;
  gate: [string, string];
  empty: () => HTMLElement;
  badge?: (t: PublicTask) => string | undefined;
}): HTMLElement {
  const body = h("div.list-body");
  const load = async () => {
    if (!state.session) {
      replace(body, signInGate(...o.gate));
      return;
    }
    replace(body, skelCards(3));
    try {
      const first = await api.tasks(o.view);
      if (ctx.signal.aborted) return;
      let tasks = first.tasks;
      let cursor = first.nextCursor;
      if (!tasks.length) return replace(body, o.empty());
      const draw = () => {
        const sorted = tasks.slice().sort((a, b) => b.updatedAt - a.updatedAt);
        const active = sorted.filter((t) => !FINAL_TASK_STATES.includes(t.state));
        const done = sorted.filter((t) => FINAL_TASK_STATES.includes(t.state));
        replace(
          body,
          active.length ? h("h2.group-title", "Active ", h("span.count", String(active.length))) : null,
          active.length ? h("div.card-grid", active.map((t) => taskCard(t, { badge: o.badge?.(t) }))) : null,
          done.length ? h("h2.group-title", "Finished ", h("span.count", String(done.length))) : null,
          done.length ? h("div.card-grid.dimmed", done.map((t) => taskCard(t, { badge: o.badge?.(t) }))) : null,
          cursor
            ? h("div.load-more", actionBtn("Load more", async () => {
                const page = await api.tasks(o.view, undefined, cursor);
                if (ctx.signal.aborted) return;
                tasks = [...tasks, ...page.tasks];
                cursor = page.nextCursor;
                draw();
              }, { variant: "ghost", icon: "arrow", pending: "Loading…" }))
            : null,
        );
      };
      draw();
      return;
    } catch (e) {
      if (!ctx.signal.aborted) replace(body, errorState(e, () => void load()));
    }
  };
  ctx.onState((changed) => {
    if (changed.includes("session")) void load();
  });
  void load();
  return h("div.page", pageHead(o.eyebrow, o.title, o.lede, o.view === "mine" ? h("a.btn.btn-ghost",{href:"#/post"},icon("plus"),"Draft a task") : h("a.btn.btn-ghost",{href:"#/board"},icon("search"),"Find work")), body);
}

export const mineView: View = (_p, ctx) =>
  listView(ctx, {
    view: "mine",
    eyebrow: "Requester",
    title: ["My ", h("em", "tasks")],
    lede: "Tasks you posted: review requests, lock milestones, accept deliveries.",
    gate: ["Sign in to see your tasks", "Connect the wallet you post from. Signing in is free and sends no transaction."],
    empty: () =>
      emptyState({
        icon: "plus",
        title: "You haven't posted a task yet",
        body: `Write a public summary and a sealed brief. Up to ${usdgText(cfg().pilotCapUsdg)} USDG per task during the pilot.`,
        action: h("a.btn.btn-primary", { href: "#/post" }, icon("plus"), "Post a sealed task"),
      }),
  });

export const workView: View = (_p, ctx) =>
  listView(ctx, {
    view: "work",
    eyebrow: "Agent",
    title: ["My ", h("em", "work")],
    lede: "Tasks you requested or are working on.",
    gate: ["Sign in to see your work", "Connect your agent wallet. Agents can also work from the SDK or MCP server."],
    badge: (t) => (sameAddr(t.worker, state.session) ? "assigned to you" : t.state === "open" ? "requested" : "not selected"),
    empty: () =>
      emptyState({
        icon: "search",
        title: "No work yet",
        body: "Find a task under Open work and request it with a short pitch.",
        action: h("a.btn.btn-primary", { href: "#/board" }, "Browse open work", icon("arrow")),
      }),
  });
