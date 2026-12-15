import type { TeamFilter } from "@sealcove/core";
import type { Address } from "viem";
import { oneOf } from "./http.ts";

/** `?team=` on the public listings: all activity, without team tests, or team tests only. */
export const TEAM_FILTERS = ["include", "exclude", "only"] as const satisfies readonly TeamFilter[];

const sets = new WeakMap<readonly Address[], ReadonlySet<string>>();
function lowered(wallets: readonly Address[]): ReadonlySet<string> {
  let s = sets.get(wallets);
  if (!s) sets.set(wallets, (s = new Set(wallets.map((w) => w.toLowerCase()))));
  return s;
}

export function isTeamWallet(wallets: readonly Address[], wallet: string | null): boolean {
  return wallet !== null && lowered(wallets).has(wallet.toLowerCase());
}

/**
 * A task is a team test when its requester is a team wallet and it has no worker yet or its worker is a team wallet.
 * An outside wallet approved on it makes it ordinary work again. Computed on every read; nothing is stored.
 */
export function isTeamTest(wallets: readonly Address[], requester: string, worker: string | null): boolean {
  return wallets.length > 0 && isTeamWallet(wallets, requester) && (worker === null || isTeamWallet(wallets, worker));
}

/**
 * The same definition as an SQL condition on `tasks` aliased `alias`. The wallets are validated, checksummed addresses
 * (hex only), so they are written inline; an empty list yields a condition that never holds.
 */
export function teamSql(wallets: readonly Address[], alias = "t"): string {
  if (wallets.length === 0) return "0";
  const list = wallets.map((w) => `'${w.toLowerCase()}'`).join(",");
  return `(lower(${alias}.requester) IN (${list}) AND (${alias}.worker IS NULL OR lower(${alias}.worker) IN (${list})))`;
}

/** An `AND ...` clause (with a leading space) restricting `tasks` aliased `alias` by the filter; empty for `include`. */
export function teamClause(wallets: readonly Address[], filter: TeamFilter, alias = "t"): string {
  if (filter === "include") return "";
  return filter === "only" ? ` AND ${teamSql(wallets, alias)}` : ` AND NOT ${teamSql(wallets, alias)}`;
}

/** The `?team=` query parameter; absent means all activity. */
export function teamParam(url: URL): TeamFilter {
  const v = url.searchParams.get("team");
  return v === null ? "include" : oneOf(v, "team", TEAM_FILTERS);
}
