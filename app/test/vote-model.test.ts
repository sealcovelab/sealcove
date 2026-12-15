import { describe, expect, test } from "bun:test";
import type { VoteResult } from "@sealcove/core";
import { resultRows, tokenText, voteRight } from "../src/vote-model.ts";

const week = { start: 1_797_033_600, end: 1_797_638_400 };
const result = (tally: [string, number, string][]): VoteResult => ({
  week,
  closedAt: week.end,
  voters: tally.reduce((s, t) => s + t[1], 0),
  totalWeight: String(tally.reduce((s, t) => s + Number(t[2]), 0)),
  tally: tally.map(([choice, voters, weight]) => ({ choice, title: choice.toUpperCase(), voters, weight })),
});

describe("vote model", () => {
  test("who may vote: signed-out visitors and non-holders are told apart", () => {
    expect(voteRight({ isHolder: undefined }, false)).toBe("signed-out");
    expect(voteRight({ isHolder: false }, true)).toBe("not-holder");
    expect(voteRight({ isHolder: true }, true)).toBe("holder");
    // An unreadable balance arrives as isHolder: false; a session without the field is not a holder either.
    expect(voteRight({}, true)).toBe("not-holder");
  });

  test("token amounts are grouped and keep at most two decimals", () => {
    expect(tokenText("0")).toBe("0");
    expect(tokenText("999")).toBe("999");
    expect(tokenText("1000000")).toBe("1,000,000");
    expect(tokenText("1234567.5")).toBe("1,234,567.5");
    expect(tokenText("12.345678")).toBe("12.34");
    expect(tokenText("12.001")).toBe("12");
  });

  test("a closed week shows each choice's share of the weight and marks the leader, ties included", () => {
    const rows = resultRows(result([["a", 3, "7500000"], ["b", 1, "2500000"], ["c", 0, "0"]]));
    expect(rows.map((r) => [r.choice, r.percent, r.leading])).toEqual([["a", 75, true], ["b", 25, false], ["c", 0, false]]);
    const tie = resultRows(result([["a", 1, "5"], ["b", 1, "5"]]));
    expect(tie.every((r) => r.leading && r.percent === 50)).toBe(true);
    const third = resultRows(result([["a", 1, "1"], ["b", 1, "1"], ["c", 1, "1"]]));
    expect(third[0]!.percent).toBe(33.3);
  });

  test("a week whose voters all sold has no leader and no division by zero", () => {
    const rows = resultRows(result([["a", 2, "0"], ["b", 1, "0"]]));
    expect(rows.every((r) => !r.leading && r.percent === 0)).toBe(true);
  });
});
