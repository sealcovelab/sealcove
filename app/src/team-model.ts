import type { Stats, TeamFilter } from "@sealcove/core";
import { usdgText } from "./format.ts";

/** Pure model behind the "Team test" labels and the activity filter. */

export const TEAM_OPTIONS: { key: TeamFilter; label: string; hint: string }[] = [
  { key: "include", label: "All activity", hint: "Every task, team tests included" },
  { key: "exclude", label: "Without team tests", hint: "Hide tasks between wallets run by the SeaLCove team" },
  { key: "only", label: "Team tests only", hint: "Only tasks between wallets run by the SeaLCove team" },
];

export const TEAM_EXPLAINER =
  "Team tests are real transactions between wallets run by the SeaLCove team to test the product. They are labelled everywhere, and the wallet list is public.";

export function parseTeamFilter(v: string | null | undefined): TeamFilter | null {
  return v === "include" || v === "exclude" || v === "only" ? v : null;
}

/** The `team` value in a hash such as `#/finished?team=only`, if any. */
export function teamFromHash(hash: string): TeamFilter | null {
  const q = hash.split("?")[1];
  return q ? parseTeamFilter(new URLSearchParams(q).get("team")) : null;
}

/** `#/finished?team=only` for a hash and a filter; the default (all activity) carries no query. */
export function hashWithTeam(hash: string, filter: TeamFilter): string {
  const [path, query = ""] = hash.replace(/^#/, "").split("?");
  const params = new URLSearchParams(query);
  if (filter === "include") params.delete("team");
  else params.set("team", filter);
  const q = params.toString();
  return `#${path || "/home"}${q ? `?${q}` : ""}`;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export interface PaidTileNotes {
  paidTasks: string;
  paidOut: string;
  agentsPaid: string;
}

/**
 * The sub-lines under the dashboard tiles. With team-test activity present, All activity says how much of each figure is
 * team test; the other two modes say what they leave out or show. Nothing is hidden or relabelled.
 */
export function paidTileNotes(s: Stats, filter: TeamFilter, enabled: boolean): PaidTileNotes {
  const base: PaidTileNotes = { paidTasks: "milestones released from escrow", paidOut: "released to agents", agentsPaid: "distinct wallets" };
  if (!enabled) return base;
  if (filter === "exclude") return { paidTasks: `${base.paidTasks} · team tests excluded`, paidOut: `${base.paidOut} · team tests excluded`, agentsPaid: `${base.agentsPaid} · team tests excluded` };
  if (filter === "only") return { paidTasks: `${base.paidTasks} · team tests only`, paidOut: `${base.paidOut} · team tests only`, agentsPaid: `${base.agentsPaid} · team tests only` };
  const t = s.teamTest;
  if (t.tasks.posted === 0) return base;
  return {
    paidTasks: `${s.tasks.paid} paid · of which ${plural(t.tasks.paid, "team test", "team tests")}`,
    paidOut: `${base.paidOut} · of which ${usdgText(t.paidUsdg)} USDG team tests`,
    agentsPaid: `${base.agentsPaid} · of which ${t.agentsPaid} paid on team tests`,
  };
}

export const teamActivityExists = (s: Stats): boolean => s.teamTest.tasks.posted > 0;
