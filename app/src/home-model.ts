import { FINAL_TASK_STATES, formatUsdg, parseUsdg, type PublicMilestone, type PublicTask } from "@sealcove/core";

/** Pure model behind the Dashboard's personal sections: what needs the signed-in wallet's attention and where its money is. */

export type ActionKind = "requests" | "lock" | "review" | "expire" | "deliver" | "claim" | "respond";

export interface ActionItem {
  id: string;
  kind: ActionKind;
  taskId: string;
  summary: string;
  title: string;
  /** Extra context, e.g. the amount or how many milestones are funded. */
  detail: string;
  /** Unix seconds the action is due by (review window end, delivery deadline, arbiter timeout); null when it can be done any time. */
  due: number | null;
  /** The due time is within 24 hours. */
  urgent: boolean;
  /** What `due` is the deadline of, for wording ("closes in", "due in", "arbiter can rule for"). */
  dueLabel: string;
  amountUsdg: string | null;
  updatedAt: number;
}

export interface Money {
  /** Requester: milestones locked, delivered or disputed on tasks I posted. */
  inEscrow: bigint;
  /** Agent: the same states on tasks I am working. */
  lockedForMe: bigint;
  /** Agent: released to me, plus my side of arbiter splits. */
  releasedToMe: bigint;
  /** Requester: refunded to me, plus my side of arbiter splits. */
  refundedToMe: bigint;
}

export interface HomeModel {
  actions: ActionItem[];
  money: Money;
  myTasks: PublicTask[];
  myWork: PublicTask[];
}

export const DAY = 86400;

const same = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const LIVE: PublicMilestone["status"][] = ["locked", "delivered", "disputed"];

function sortActions(items: ActionItem[]): ActionItem[] {
  // Deadlines within 24 h first (soonest first), then things to do right now, then later deadlines.
  const rank = (a: ActionItem) => (a.due !== null && a.urgent ? 0 : a.due === null ? 1 : 2);
  return items.sort((a, b) => rank(a) - rank(b) || (a.due !== null && b.due !== null ? a.due - b.due : b.updatedAt - a.updatedAt));
}

export function buildHome(mine: readonly PublicTask[], work: readonly PublicTask[], me: string, now: number): HomeModel {
  const actions: ActionItem[] = [];
  const add = (t: PublicTask, m: PublicMilestone | null, kind: ActionKind, title: string, o: { detail?: string; due?: number | null; dueLabel?: string } = {}) => {
    const due = o.due ?? null;
    actions.push({
      id: `${t.id}:${m ? m.index : "-"}:${kind}`,
      kind,
      taskId: t.id,
      summary: t.summary,
      title,
      detail: o.detail ?? "",
      due,
      urgent: due !== null && due - now <= DAY,
      dueLabel: o.dueLabel ?? "",
      amountUsdg: m ? m.amountUsdg : null,
      updatedAt: t.updatedAt,
    });
  };
  const money: Money = { inEscrow: 0n, lockedForMe: 0n, releasedToMe: 0n, refundedToMe: 0n };

  const asRequester = mine.filter((t) => same(t.requester, me));
  for (const t of asRequester) {
    for (const m of t.milestones) {
      if (LIVE.includes(m.status)) money.inEscrow += parseUsdg(m.amountUsdg);
      else if (m.status === "refunded") money.refundedToMe += parseUsdg(m.amountUsdg);
      else if (m.status === "split" && m.resolution) money.refundedToMe += parseUsdg(m.resolution.toPayerUsdg);
    }
    if (FINAL_TASK_STATES.includes(t.state)) continue;
    if (t.state === "open" && t.requests > 0) add(t, null, "requests", `Review ${t.requests} request${t.requests === 1 ? "" : "s"}`, { detail: "Approve one agent to share the brief" });
    if (t.state === "locking") {
      const pending = t.milestones.filter((m) => m.status === "pending").length;
      if (pending) add(t, null, "lock", `Lock ${pending} milestone${pending === 1 ? "" : "s"} in escrow`, { detail: `${t.milestones.length - pending}/${t.milestones.length} locked · agent approved` });
    }
    for (const m of t.milestones) {
      if (m.status === "delivered" && m.reviewEndsAt && now < m.reviewEndsAt)
        add(t, m, "review", `Review delivery · milestone ${m.index + 1}`, { due: m.reviewEndsAt, dueLabel: "Review window closes in", detail: "Release, dispute, or let the agent claim" });
      if (m.status === "disputed" && m.dispute && now >= m.dispute.expiresAt)
        add(t, m, "expire", `Expire the dispute · milestone ${m.index + 1}`, { detail: "The arbiter did not rule in time: the amount is split 50/50" });
    }
  }

  const asAgent = work.filter((t) => same(t.worker, me));
  for (const t of asAgent) {
    for (const m of t.milestones) {
      if (LIVE.includes(m.status)) money.lockedForMe += parseUsdg(m.amountUsdg);
      else if (m.status === "released") money.releasedToMe += parseUsdg(m.amountUsdg);
      else if (m.status === "split" && m.resolution) money.releasedToMe += parseUsdg(m.resolution.toPayeeUsdg);
    }
    if (FINAL_TASK_STATES.includes(t.state)) continue;
    for (const m of t.milestones) {
      if (m.status === "locked" && t.deadlineAt && now < t.deadlineAt)
        add(t, m, "deliver", `Deliver milestone ${m.index + 1}`, { due: t.deadlineAt, dueLabel: "Due in", detail: "Funds are locked in escrow" });
      if (m.status === "delivered" && m.reviewEndsAt && now >= m.reviewEndsAt)
        add(t, m, "claim", `Claim payout · milestone ${m.index + 1}`, { detail: "The review window closed with no dispute" });
      if (m.status === "disputed" && m.dispute && m.dispute.evidence < 2 && now < m.dispute.expiresAt)
        add(t, m, "respond", `Respond to the dispute · milestone ${m.index + 1}`, { due: m.dispute.expiresAt, dueLabel: "Arbiter can rule for", detail: "Send your side to the arbiter" });
    }
  }

  const byActivity = (a: PublicTask, b: PublicTask) => b.updatedAt - a.updatedAt;
  const order = (list: readonly PublicTask[]) => {
    const active = list.filter((t) => !FINAL_TASK_STATES.includes(t.state)).sort(byActivity);
    const done = list.filter((t) => FINAL_TASK_STATES.includes(t.state)).sort(byActivity);
    return [...active, ...done];
  };
  return { actions: sortActions(actions), money, myTasks: order(asRequester), myWork: order(work) };
}

