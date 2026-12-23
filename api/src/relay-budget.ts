import type { Database } from "bun:sqlite";
import type { Address } from "viem";
import { HttpError } from "./http.ts";
import type { Deps } from "./model.ts";

/** Usage rows are only read over the last 24 hours; the extra day keeps a clock skew or a late sweep harmless. */
export const RELAY_USAGE_KEEP_SECONDS = 2 * 86_400;

const WINDOWS = [
  { seconds: 3600, label: "hour", limit: "relayTxsPerHourWallet" },
  { seconds: 86_400, label: "24 hours", limit: "relayTxsPerDayWallet" },
] as const;

/** Refusals since this process started, per database (a counter, like any Prometheus one, restarts from 0). */
const refusals = new WeakMap<Database, number>();

export const relayRefusals = (db: Database): number => refusals.get(db) ?? 0;

/**
 * Runs `send`, one relayed transaction that spends the relayer's gas for `wallet`, against the wallet's rolling hourly
 * and daily budget (`RELAY_TXS_PER_*_WALLET`). Only lock and deliver are counted: every gas-burning cycle starts with a
 * counted lock, and a redelivery loop is covered by counting deliver. Refund and dispute add no abuse surface and stay
 * exempt, so a user can always recover funds or open a time-limited dispute; so do settlement (release, claim, expire,
 * arbiter ruling, return to payer, attestation, reputation feedback, chain sync).
 *
 * The slot is taken before the send and given back when the send fails: two concurrent calls cannot both pass the
 * check on the last free slot, and a transaction the node did not accept never costs budget.
 */
export async function withRelayBudget<T>(d: Deps, wallet: Address, send: () => Promise<T>): Promise<T> {
  const limits = await d.holders.limitsFor(wallet);
  const now = d.now();
  const slot = d.db.transaction(() => {
    let retry = 0;
    let refused = "";
    for (const w of WINDOWS) {
      const max = limits[w.limit];
      if (max <= 0) continue;
      const used = d.db
        .query<{ n: number; oldest: number | null }, [string, number]>("SELECT COUNT(*) AS n, MIN(at) AS oldest FROM relay_usage WHERE address = ? AND at > ?")
        .get(wallet, now - w.seconds)!;
      if (used.n < max) continue;
      retry = Math.max(retry, (used.oldest ?? now) + w.seconds - now);
      refused ||= `you relayed ${used.n} transactions in the last ${w.label} (limit ${max})`;
    }
    if (refused) {
      refusals.set(d.db, relayRefusals(d.db) + 1);
      throw new HttpError(429, `${refused}; the server pays the gas for these, so try again later (refunds, disputes and settling an existing deal are never limited)`, {
        "retry-after": String(Math.max(1, retry)),
      });
    }
    return d.db.query("INSERT INTO relay_usage (address, at) VALUES (?, ?)").run(wallet, now).lastInsertRowid;
  })();
  try {
    return await send();
  } catch (err) {
    d.db.query("DELETE FROM relay_usage WHERE rowid = ?").run(slot);
    throw err;
  }
}

/** Drops usage older than the longest window; called by the background sweep. */
export function pruneRelayUsage(d: Deps): void {
  d.db.query("DELETE FROM relay_usage WHERE at < ?").run(d.now() - RELAY_USAGE_KEEP_SECONDS);
}
