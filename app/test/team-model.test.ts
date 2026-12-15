import { describe, expect, test } from "bun:test";
import type { Stats } from "@sealcove/core";
import { hashWithTeam, paidTileNotes, parseTeamFilter, teamFromHash } from "../src/team-model.ts";

const stats = (team: Stats["teamTest"]): Stats => ({
  tasks: { posted: 9, open: 2, working: 1, paid: 4, refunded: 1, cancelled: 0 },
  money: { lockedUsdg: "0", paidUsdg: "10.5", refundedUsdg: "1", averageTaskUsdg: "2", lastPayoutAt: null },
  people: { requesters: 4, agents: 3, agentsPaid: 3 },
  speed: { medianLockToFirstReleaseHours: null },
  recentPayouts: [],
  teamTest: team,
});

describe("team filter in the URL", () => {
  test("reads only known values; the default carries no query and other query parts survive", () => {
    expect(parseTeamFilter("only")).toBe("only");
    expect(parseTeamFilter("everything")).toBeNull();
    expect(teamFromHash("#/finished?team=exclude")).toBe("exclude");
    expect(teamFromHash("#/finished?team=bogus")).toBeNull();
    expect(teamFromHash("#/finished")).toBeNull();
    expect(hashWithTeam("#/finished", "only")).toBe("#/finished?team=only");
    expect(hashWithTeam("#/finished?team=only", "include")).toBe("#/finished");
    expect(hashWithTeam("#/stats?x=1&team=only", "exclude")).toBe("#/stats?x=1&team=exclude");
  });
});

describe("dashboard tile sub-lines", () => {
  const mixed = stats({ tasks: { posted: 5, paid: 1 }, paidUsdg: "6", agentsPaid: 2 });

  test("all activity states the team share truthfully; nothing extra without team activity", () => {
    const n = paidTileNotes(mixed, "include", true);
    expect(n.paidTasks).toBe("4 paid · of which 1 team test");
    expect(n.paidOut).toContain("of which 6 USDG team tests");
    expect(n.agentsPaid).toContain("of which 2 paid on team tests");
    const none = paidTileNotes(stats({ tasks: { posted: 0, paid: 0 }, paidUsdg: "0", agentsPaid: 0 }), "include", true);
    expect(none).toEqual({ paidTasks: "milestones released from escrow", paidOut: "released to agents", agentsPaid: "distinct wallets" });
    expect(paidTileNotes(mixed, "include", false)).toEqual(none);
  });

  test("restricted modes say what they leave out or show", () => {
    expect(paidTileNotes(mixed, "exclude", true).paidOut).toContain("team tests excluded");
    expect(paidTileNotes(mixed, "only", true).paidTasks).toContain("team tests only");
    expect(paidTileNotes(stats({ tasks: { posted: 5, paid: 2 }, paidUsdg: "6", agentsPaid: 2 }), "include", true).paidTasks).toBe("4 paid · of which 2 team tests");
  });
});
