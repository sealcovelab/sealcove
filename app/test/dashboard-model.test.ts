import { describe, expect, test } from "bun:test";
import type { PublicTask, Stats } from "@sealcove/core";
import { newestOpen, paidTiles } from "../src/dashboard-model.ts";
import { utcDate, utcTime } from "../src/format.ts";

const stats = (o: Partial<Stats["money"]> = {}, paid = 3, agentsPaid = 2): Stats => ({
  tasks: { posted: 9, open: 2, working: 1, paid, refunded: 0, cancelled: 0 },
  money: { lockedUsdg: "0", paidUsdg: "1234.5", refundedUsdg: "0", averageTaskUsdg: "0", lastPayoutAt: null, ...o },
  people: { requesters: 4, agents: 3, agentsPaid },
  speed: { medianLockToFirstReleaseHours: null },
  recentPayouts: [],
  teamTest: { tasks: { posted: 0, paid: 0 }, paidUsdg: "0", agentsPaid: 0 },
});

describe("dashboard model", () => {
  test("paid tiles read the stats exactly and format the last payout in UTC", () => {
    // 2026-12-31 23:59:30 UTC is already the next day in UTC+1; the text must not depend on the reader's zone.
    const at = Date.UTC(2026, 11, 31, 23, 59, 30) / 1000;
    expect(paidTiles(stats({ lastPayoutAt: at }))).toEqual({ paidTasks: "3", paidOut: "1234.5", agentsPaid: "2", lastPayout: "31 Dec 2026", lastPayoutTime: "23:59 UTC" });
    expect(utcDate(Date.UTC(2027, 0, 1, 0, 0, 0) / 1000)).toBe("1 Jan 2027");
    expect(utcTime(Date.UTC(2027, 0, 1, 0, 5, 0) / 1000)).toBe("00:05 UTC");
  });

  test("no payout yet: placeholders, never a 1970 date", () => {
    expect(paidTiles(stats({ paidUsdg: "0" }, 0, 0))).toEqual({ paidTasks: "0", paidOut: "0", agentsPaid: "0", lastPayout: "—", lastPayoutTime: "" });
  });

  test("newest open tasks: open only, newest first, capped, input untouched", () => {
    const t = (id: string, createdAt: number, state: PublicTask["state"] = "open") => ({ id, createdAt, state }) as PublicTask;
    const input = [t("a", 10), t("b", 30), t("c", 20, "working"), t("d", 20), t("e", 5)];
    expect(newestOpen(input, 3).map((x) => x.id)).toEqual(["b", "d", "a"]);
    expect(input.map((x) => x.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(newestOpen([], 5)).toEqual([]);
  });
});
