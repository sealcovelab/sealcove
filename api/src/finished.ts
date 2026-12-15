import { getAddress } from "viem";
import { formatUsdg, txUrl, type Category, type FinishedPage, type FinishedResult, type FinishedTask, type Hex, type TeamFilter } from "@sealcove/core";
import { bad, oneOf } from "./http.ts";
import type { Deps } from "./model.ts";
import { isTeamTest, teamClause, teamParam } from "./team.ts";

const RESULTS = ["paid", "refunded", "closed", "cancelled"] as const satisfies readonly FinishedResult[];
const DEFAULT_PAGE = 25;
const MAX_PAGE = 100;
const TTL_SECONDS = 5;
const CACHE_MAX = 64;

/** `finishedAt.id` of the last task of a page: newest finish first, then id. */
const CURSOR = /^(\d{1,12})\.([0-9a-f]{16})$/;

interface Row {
  id: string;
  summary: string;
  category: Category;
  state: FinishedResult;
  bounty_atomic: number;
  worker: string | null;
  requester: string;
  funded: number;
  milestones: number;
  finished_at: number;
  paid: number;
  refunded: number;
  release_tx: Hex | null;
  refund_tx: Hex | null;
}

/**
 * Tasks that left the market, newest first. Final tasks never change, so a page is a pure function of its key and
 * can be reused for a few seconds. Only fields the board, the proof page and the agent directory already publish.
 */
export function createFinished(d: Deps): (url: URL) => FinishedPage {
  const cache = new Map<string, { at: number; page: FinishedPage }>();
  const counts = new Map<TeamFilter, { at: number; value: FinishedPage["counts"] }>();

  function countAll(now: number, team: TeamFilter): FinishedPage["counts"] {
    const hit = counts.get(team);
    if (hit && now - hit.at < TTL_SECONDS) return hit.value;
    const byState = Object.fromEntries(
      d.db
        .query<{ state: string; n: number }, []>(`SELECT t.state AS state, COUNT(*) AS n FROM tasks t WHERE t.state IN ('paid','refunded','closed','cancelled')${teamClause(d.config.teamTestWallets, team)} GROUP BY t.state`)
        .all()
        .map((r) => [r.state, r.n]),
    );
    const value = { all: 0, paid: 0, refunded: 0, closed: 0, cancelled: 0 } as FinishedPage["counts"];
    for (const r of RESULTS) {
      value[r] = byState[r] ?? 0;
      value.all += value[r];
    }
    counts.set(team, { at: now, value });
    return value;
  }

  const toItem = (r: Row): FinishedTask => {
    const release = r.release_tx;
    const refund = r.refund_tx;
    return {
      taskId: r.id,
      summary: r.summary,
      category: r.category,
      result: r.state,
      bountyUsdg: formatUsdg(BigInt(r.bounty_atomic)),
      paidUsdg: formatUsdg(BigInt(r.paid)),
      refundedUsdg: formatUsdg(BigInt(r.refunded)),
      milestones: r.milestones,
      worker: r.worker && r.funded > 0 ? (getAddress(r.worker) as Hex) : null,
      finishedAt: r.finished_at,
      releaseTx: release,
      refundTx: refund,
      txUrls: { release: release ? txUrl(release, d.config.explorerUrl) : null, refund: refund ? txUrl(refund, d.config.explorerUrl) : null },
      teamTest: isTeamTest(d.config.teamTestWallets, r.requester, r.worker),
    };
  };

  return (url) => {
    const resultParam = url.searchParams.get("result");
    const result = resultParam ? oneOf(resultParam, "result", RESULTS) : null;
    const limitParam = url.searchParams.get("limit");
    let limit = DEFAULT_PAGE;
    if (limitParam !== null) {
      limit = Number(limitParam);
      if (!/^\d+$/.test(limitParam) || limit < 1 || limit > MAX_PAGE) throw bad(`limit must be an integer 1–${MAX_PAGE}`);
    }
    const cursorParam = url.searchParams.get("cursor");
    const cursor = cursorParam === null ? null : CURSOR.exec(cursorParam);
    if (cursorParam !== null && !cursor) throw bad("cursor is not one this server issued");

    const team = teamParam(url);
    const now = d.now();
    const key = `${team}|${result ?? ""}|${limit}|${cursorParam ?? ""}`;
    const hit = cache.get(key);
    if (hit && now - hit.at < TTL_SECONDS) return hit.page;

    const where = ["t.state IN ('paid','refunded','closed','cancelled')"];
    const args: (string | number)[] = [];
    if (team !== "include") where.push(teamClause(d.config.teamTestWallets, team).slice(" AND ".length));
    if (result) {
      where.push("t.state = ?");
      args.push(result);
    }
    if (cursor) {
      where.push("(COALESCE(t.finalized_at, t.updated_at) < ? OR (COALESCE(t.finalized_at, t.updated_at) = ? AND t.id > ?))");
      args.push(Number(cursor[1]), Number(cursor[1]), cursor[2]!);
    }
    const fetched = d.db
      .query<Row, (string | number)[]>(
        `SELECT t.id, t.summary, t.category, t.state, t.bounty_atomic, t.worker, t.requester, COALESCE(t.finalized_at, t.updated_at) AS finished_at,
                (SELECT COUNT(*) FROM milestones m WHERE m.task_id = t.id) AS milestones,
                (SELECT COUNT(*) FROM milestones m WHERE m.task_id = t.id AND m.locked_at IS NOT NULL) AS funded,
                (SELECT COALESCE(SUM(m.paid_atomic), 0) FROM milestones m WHERE m.task_id = t.id AND m.status IN ('released','split')) AS paid,
                (SELECT COALESCE(SUM(m.amount_atomic - COALESCE(m.paid_atomic, 0)), 0) FROM milestones m
                   WHERE m.task_id = t.id AND m.status IN ('refunded','split')) AS refunded,
                (SELECT COALESCE(m.release_tx, m.resolve_tx) FROM milestones m WHERE m.task_id = t.id AND m.status IN ('released','split')
                   ORDER BY COALESCE(m.released_at, m.split_at) DESC, m.idx DESC LIMIT 1) AS release_tx,
                (SELECT COALESCE(m.refund_tx, m.resolve_tx) FROM milestones m WHERE m.task_id = t.id AND m.status IN ('refunded','split')
                   ORDER BY COALESCE(m.refunded_at, m.split_at) DESC, m.idx DESC LIMIT 1) AS refund_tx
         FROM tasks t WHERE ${where.join(" AND ")}
         ORDER BY finished_at DESC, t.id LIMIT ${limit + 1}`,
      )
      .all(...args);
    const rows = fetched.slice(0, limit);
    const last = rows.at(-1);
    const page: FinishedPage = {
      items: rows.map(toItem),
      counts: countAll(now, team),
      nextCursor: fetched.length > limit && last ? `${last.finished_at}.${last.id}` : null,
    };
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
    cache.set(key, { at: now, page });
    return page;
  };
}
