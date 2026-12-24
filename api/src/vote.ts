import { formatUnits, type Address } from "viem";
import type { VoteOption, VoteResult, VoteStatus, VoteWeek } from "@sealcove/core";
import { HttpError, forbidden, oneOf } from "./http.ts";
import { need, type Deps } from "./model.ts";

/**
 * The ballot of the weekly vote on what SeaLCove builds next. A fixed list in code: edit it here (ids are stable keys that
 * stored votes and frozen results refer to; never reuse an id for another idea, retire it by removing it).
 */
export const BALLOT: readonly VoteOption[] = [
  { id: "translation-localization", title: "Translation & localization", text: "Task template for translating and localizing text, docs and UI strings with glossary and tone checks." },
  { id: "design-brand", title: "Design & brand", text: "Task template for logos, banners and brand assets, delivered as files with a reviewable spec." },
  { id: "ops-monitoring", title: "Ops & monitoring", text: "Task template for setting up uptime checks, alerts and runbooks for a service." },
  { id: "data-labeling", title: "Data labeling", text: "Task template for labeling or cleaning a dataset against a written guideline, spot-checked on delivery." },
];

const WEEK_SECONDS = 7 * 86_400;
/** The Unix epoch was a Thursday; the first Monday 00:00 UTC is 1970-01-05. */
const FIRST_MONDAY = 4 * 86_400;
/** How many closed weeks `GET /api/vote` lists. */
const RESULT_WEEKS = 12;
/** After a close failed (a balance was unreadable) the next attempt waits this long, so an RPC outage does not stall every request. */
const CLOSE_RETRY_SECONDS = 30;

/** The week `t` (unix seconds) falls in: Monday 00:00 UTC up to the next Monday. */
export function weekOf(t: number): VoteWeek {
  const start = t - ((((t - FIRST_MONDAY) % WEEK_SECONDS) + WEEK_SECONDS) % WEEK_SECONDS);
  return { start, end: start + WEEK_SECONDS };
}

interface TallyRow {
  choice: string;
  voters: number;
  /** Atomic token units, decimal string. */
  weight: string;
}

export interface Voting {
  status(me: Address | null): Promise<VoteStatus>;
  cast(me: Address | null, body: Record<string, unknown>): Promise<{ week: VoteWeek; yourVote: string }>;
  /** Freezes the tally of every finished week. The server calls it on a timer, so a week closes at its boundary. */
  closeDueWeeks(): Promise<void>;
}

export function createVoting(d: Deps): Voting {
  const token = d.config.token!;
  const titles = new Map(BALLOT.map((o) => [o.id, o.title]));
  let closing: Promise<void> | null = null;
  let retryAt = 0;

  /**
   * Freezes every finished week that has votes and no result yet, with each voter weighted by the balance read now (the
   * moment of the close: no dependency on archive state, so a wallet that sold since voting weighs what it holds now).
   * A week whose balances cannot all be read stays open and is retried later; a result is written once and never changes.
   */
  function closeDueWeeks(): Promise<void> {
    if (closing) return closing;
    if (d.now() < retryAt) return Promise.resolve();
    const due = d.db
      .query<{ week: number }, [number]>(
        "SELECT DISTINCT v.week FROM votes v WHERE v.week < ? AND NOT EXISTS (SELECT 1 FROM vote_results r WHERE r.week = v.week) ORDER BY v.week",
      )
      .all(weekOf(d.now()).start);
    if (due.length === 0) return Promise.resolve();
    closing = (async () => {
      for (const { week } of due) {
        if (!(await closeWeek(week))) {
          retryAt = d.now() + CLOSE_RETRY_SECONDS;
          return;
        }
      }
    })().finally(() => {
      closing = null;
    });
    return closing;
  }

  async function closeWeek(week: number): Promise<boolean> {
    const votes = d.db.query<{ wallet: Address; choice: string }, [number]>("SELECT wallet, choice FROM votes WHERE week = ?").all(week);
    const read = await d.holders.readAll(votes.map((v) => v.wallet));
    if (!read) return false;
    const byChoice = new Map<string, TallyRow>(BALLOT.map((o) => [o.id, { choice: o.id, voters: 0, weight: "0" }]));
    for (const v of votes) {
      const row = byChoice.get(v.choice) ?? { choice: v.choice, voters: 0, weight: "0" };
      row.voters++;
      row.weight = (BigInt(row.weight) + read.balances.get(v.wallet)!).toString();
      byChoice.set(v.choice, row);
    }
    d.db
      .query("INSERT OR IGNORE INTO vote_results (week, closed_at, decimals, tally) VALUES (?, ?, ?, ?)")
      .run(week, d.now(), read.decimals, JSON.stringify([...byChoice.values()]));
    return true;
  }

  function results(): VoteResult[] {
    const rows = d.db
      .query<{ week: number; closed_at: number; decimals: number; tally: string }, [number]>(
        "SELECT week, closed_at, decimals, tally FROM vote_results ORDER BY week DESC LIMIT ?",
      )
      .all(RESULT_WEEKS);
    return rows.map((r) => {
      const tally = (JSON.parse(r.tally) as TallyRow[])
        .map((t) => ({ ...t, atomic: BigInt(t.weight) }))
        .sort((a, b) => (a.atomic === b.atomic ? 0 : a.atomic > b.atomic ? -1 : 1));
      const total = tally.reduce((s, t) => s + t.atomic, 0n);
      return {
        week: { start: r.week, end: r.week + WEEK_SECONDS },
        closedAt: r.closed_at,
        voters: tally.reduce((s, t) => s + t.voters, 0),
        totalWeight: formatUnits(total, r.decimals),
        tally: tally.map((t) => ({ choice: t.choice, title: titles.get(t.choice) ?? t.choice, voters: t.voters, weight: formatUnits(t.atomic, r.decimals) })),
      };
    });
  }

  return {
    closeDueWeeks,

    async status(me) {
      await closeDueWeeks();
      const week = weekOf(d.now());
      const voters = d.db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM votes WHERE week = ?").get(week.start)!.n;
      const out: VoteStatus = { ballot: [...BALLOT], week, voters, results: results() };
      if (me) {
        const mine = d.db.query<{ choice: string }, [number, string]>("SELECT choice FROM votes WHERE week = ? AND wallet = ?").get(week.start, me);
        out.yourVote = mine?.choice ?? null;
        out.isHolder = await d.holders.isHolder(me);
      }
      return out;
    },

    async cast(me0, body) {
      const me = need(me0);
      const choice = oneOf(body.choice, "choice", BALLOT.map((o) => o.id));
      await closeDueWeeks();
      const held = await d.holders.status(me);
      if (held === "unreadable") throw new HttpError(503, "your token balance cannot be read right now; try again in a minute", { "retry-after": "30" });
      if (held === "not-holder") throw forbidden(`voting needs at least ${token.holderMin.toLocaleString("en-US")} ${token.symbol}`);
      const week = weekOf(d.now());
      const now = d.now();
      // The one vote of this wallet this week; voting again replaces it until the week closes (a trigger refuses any write after).
      d.db
        .query(
          `INSERT INTO votes (week, wallet, choice, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (week, wallet) DO UPDATE SET choice = excluded.choice, updated_at = excluded.updated_at`,
        )
        .run(week.start, me, choice, now, now);
      return { week, yourVote: choice };
    },
  };
}
