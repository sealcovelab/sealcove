import type { PublicTask, Stats } from "@sealcove/core";
import { usdgText, utcDate, utcTime } from "./format.ts";

/** Pure model behind the public sections of the Dashboard. */

export interface PaidTiles {
  paidTasks: string;
  paidOut: string;
  agentsPaid: string;
  /** "14 Dec 2026", or "—" before the first payout. */
  lastPayout: string;
  /** "14:32 UTC" under the date; empty before the first payout. */
  lastPayoutTime: string;
}

export function paidTiles(s: Stats): PaidTiles {
  const at = s.money.lastPayoutAt;
  return {
    paidTasks: String(s.tasks.paid),
    paidOut: usdgText(s.money.paidUsdg),
    agentsPaid: String(s.people.agentsPaid),
    lastPayout: at ? utcDate(at) : "—",
    lastPayoutTime: at ? utcTime(at) : "",
  };
}

/** The newest `limit` open tasks, newest first. Does not reorder the input. */
export function newestOpen(tasks: readonly PublicTask[], limit: number): PublicTask[] {
  return tasks
    .filter((t) => t.state === "open")
    .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1))
    .slice(0, limit);
}
