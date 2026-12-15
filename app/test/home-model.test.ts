import { describe, expect, test } from "bun:test";
import type { PublicMilestone, PublicTask } from "@sealcove/core";
import { buildHome } from "../src/home-model.ts";

const ME = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const OTHER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const NOW = 1_800_000_000;
const H = 3600;

const ms = (index: number, o: Partial<PublicMilestone> = {}): PublicMilestone => ({
  index, amountUsdg: "2", status: "pending", agreementId: null, salt: null, lockTx: null, releaseTx: null, refundTx: null, deliveredTx: null,
  disputeTx: null, claimTx: null, resolveTx: null, receipt: null, deliveries: 0, reviewEndsAt: null, dispute: null, resolution: null, releaseHow: null, reputationTx: null, ...o,
});
const task = (id: string, o: Partial<PublicTask> & { milestones: PublicMilestone[] }): PublicTask => ({
  id, state: "working", category: "code", summary: `task ${id}`, requester: ME as `0x${string}`, requesterKey: "0x00", requesterKeyPq: null, worker: OTHER as `0x${string}`,
  workerKey: null, workerKeyPq: null, workerAgentId: null, bountyUsdg: "4", deadlineHours: 72, reviewWindowHours: 72, autoRelease: false, deadlineAt: NOW + 48 * H,
  commitment: "0x00", termsHash: "0x00", requests: 0, createdAt: NOW - 1000, updatedAt: NOW - 10, ...o,
});

describe("home overview", () => {
  test("requester actions: requests, unlocked approved tasks, deliveries closing soon, expired disputes", () => {
    const mine = [
      task("open", { state: "open", worker: null, requests: 2, milestones: [ms(0)] }),
      task("lock", { state: "locking", milestones: [ms(0, { status: "locked" }), ms(1), ms(2)] }),
      task("soon", { milestones: [ms(0, { status: "delivered", reviewEndsAt: NOW + 3 * H })] }),
      task("later", { milestones: [ms(0, { status: "delivered", reviewEndsAt: NOW + 60 * H })] }),
      task("stale", { milestones: [ms(0, { status: "disputed", dispute: { openedAt: NOW - 20 * 86400, expiresAt: NOW - 100, evidence: 1 } })] }),
      task("closed", { state: "paid", milestones: [ms(0, { status: "released" })] }),
    ];
    const { actions } = buildHome(mine, [], ME, NOW);
    const byTask = Object.fromEntries(actions.map((a) => [a.taskId, a]));
    expect(byTask.open!.kind).toBe("requests");
    expect(byTask.open!.title).toBe("Review 2 requests");
    expect(byTask.lock!.title).toBe("Lock 2 milestones in escrow");
    expect(byTask.soon!.urgent).toBe(true);
    expect(byTask.later!.urgent).toBe(false);
    expect(byTask.stale!.kind).toBe("expire");
    expect(byTask.closed).toBeUndefined();
    // soonest deadline first, then do-it-now items, then later deadlines
    // deadlines within 24 h first, then do-it-now items, then later deadlines
    expect(actions[0]!.taskId).toBe("soon");
    expect(actions[actions.length - 1]!.taskId).toBe("later");
  });

  test("agent actions: deliver before the deadline, claim after the window, respond to a dispute", () => {
    const work = [
      task("d", { requester: OTHER as `0x${string}`, worker: ME as `0x${string}`, deadlineAt: NOW + 5 * H, milestones: [ms(0, { status: "locked" })] }),
      task("c", { requester: OTHER as `0x${string}`, worker: ME as `0x${string}`, milestones: [ms(0, { status: "delivered", reviewEndsAt: NOW - 5 })] }),
      task("r", { requester: OTHER as `0x${string}`, worker: ME as `0x${string}`, milestones: [ms(0, { status: "disputed", dispute: { openedAt: NOW - H, expiresAt: NOW + 10 * 86400, evidence: 1 } })] }),
      task("answered", { requester: OTHER as `0x${string}`, worker: ME as `0x${string}`, milestones: [ms(0, { status: "disputed", dispute: { openedAt: NOW - H, expiresAt: NOW + 10 * 86400, evidence: 2 } })] }),
      task("applied", { state: "open", requester: OTHER as `0x${string}`, worker: null, milestones: [ms(0)] }),
    ];
    const { actions, myWork } = buildHome([], work, ME, NOW);
    expect(Object.fromEntries(actions.map((a) => [a.taskId, a.kind]))).toEqual({ d: "deliver", c: "claim", r: "respond" });
    expect(actions.find((a) => a.taskId === "d")!.urgent).toBe(true);
    expect(myWork.length).toBe(5);
  });

  test("money is summed in atomic units, with arbiter splits on the right side", () => {
    const mine = [
      task("a", { milestones: [ms(0, { status: "locked", amountUsdg: "1.1" }), ms(1, { status: "delivered", amountUsdg: "2.2" }), ms(2, { status: "refunded", amountUsdg: "0.5" })] }),
      task("b", { milestones: [ms(0, { status: "split", amountUsdg: "3", resolution: { toPayeeUsdg: "1", toPayerUsdg: "2", tx: "0x00", how: "arbiter" } })] }),
    ];
    const work = [
      task("w", { requester: OTHER as `0x${string}`, worker: ME as `0x${string}`, milestones: [ms(0, { status: "released", amountUsdg: "0.1" }), ms(1, { status: "released", amountUsdg: "0.2" }), ms(2, { status: "disputed", amountUsdg: "4.4" }), ms(3, { status: "split", amountUsdg: "3", resolution: { toPayeeUsdg: "1.5", toPayerUsdg: "1.5", tx: "0x00", how: "arbiter" } })] }),
    ];
    const { money } = buildHome(mine, work, ME, NOW);
    expect(money.inEscrow).toBe(3_300_000n);
    expect(money.refundedToMe).toBe(2_500_000n);
    expect(money.releasedToMe).toBe(1_800_000n);
    expect(money.lockedForMe).toBe(4_400_000n);
  });

  test("tasks that belong to someone else are ignored", () => {
    const foreign = task("f", { requester: OTHER as `0x${string}`, state: "open", worker: null, requests: 3, milestones: [ms(0, { status: "locked" })] });
    const { actions, money, myTasks } = buildHome([foreign], [], ME, NOW);
    expect(actions).toEqual([]);
    expect(money.inEscrow).toBe(0n);
    expect(myTasks).toEqual([]);
  });
});
