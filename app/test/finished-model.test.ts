import { describe, expect, test } from "bun:test";
import type { FinishedTask } from "@sealcove/core";
import { appendUnique, finishedTabs, finishedTxs, resultNote } from "../src/finished-model.ts";

const task = (o: Partial<FinishedTask> = {}): FinishedTask => ({
  taskId: "aaaaaaaaaaaaaaaa",
  summary: "s",
  category: "research",
  result: "paid",
  bountyUsdg: "3",
  paidUsdg: "3",
  refundedUsdg: "0",
  milestones: 1,
  worker: null,
  finishedAt: 1,
  releaseTx: null,
  refundTx: null,
  txUrls: { release: null, refund: null },
  ...o,
});

describe("finished tasks model", () => {
  test("tabs carry the server's totals, whatever filter is active", () => {
    const tabs = finishedTabs({ all: 9, paid: 4, refunded: 2, closed: 1, cancelled: 2 });
    expect(tabs.map((t) => [t.key, t.label, t.count])).toEqual([
      ["", "All", 9],
      ["paid", "Paid", 4],
      ["refunded", "Refunded", 2],
      ["closed", "Split / closed", 1],
      ["cancelled", "Cancelled", 2],
    ]);
  });

  test("the result note says what went back to the requester, exactly", () => {
    expect(resultNote(task({ result: "paid" }))).toBeNull();
    expect(resultNote(task({ result: "cancelled", paidUsdg: "0" }))).toBeNull();
    expect(resultNote(task({ result: "refunded", paidUsdg: "0", refundedUsdg: "2.500000" }))).toBe("2.5 returned");
    expect(resultNote(task({ result: "closed", paidUsdg: "1", refundedUsdg: "3" }))).toBe("1 paid · 3 returned");
  });

  test("a split settles both sides in one transaction: listed once; a mix lists both", () => {
    const urls = { release: "https://x/tx/0xa", refund: "https://x/tx/0xb" };
    expect(finishedTxs(task({ releaseTx: "0xa", refundTx: "0xa", txUrls: { release: urls.release, refund: "https://x/tx/0xa" } })).map((t) => t.kind)).toEqual(["release"]);
    expect(finishedTxs(task({ releaseTx: "0xa", refundTx: "0xb", txUrls: urls })).map((t) => [t.kind, t.hash])).toEqual([["release", "0xa"], ["refund", "0xb"]]);
    expect(finishedTxs(task())).toEqual([]);
  });

  test("a page that overlaps the previous one does not repeat tasks", () => {
    const a = task({ taskId: "a" });
    const b = task({ taskId: "b" });
    const c = task({ taskId: "c" });
    expect(appendUnique([a, b], [b, c]).map((t) => t.taskId)).toEqual(["a", "b", "c"]);
  });
});
