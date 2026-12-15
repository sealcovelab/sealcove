import type { FinishedPage, FinishedResult, FinishedTask } from "@sealcove/core";
import { usdgText } from "./format.ts";

/** Pure model behind the Finished tasks page. */

export type FinishedFilter = FinishedResult | "";

export interface FinishedTab {
  key: FinishedFilter;
  label: string;
  hint: string;
  count: number;
}

const TABS: { key: FinishedFilter; label: string; hint: string }[] = [
  { key: "", label: "All", hint: "Every task that left the market" },
  { key: "paid", label: "Paid", hint: "Every milestone was released to the agent" },
  { key: "refunded", label: "Refunded", hint: "Every milestone went back to the requester" },
  { key: "closed", label: "Split / closed", hint: "Money moved but not all to one side: an arbiter split, or some milestones paid and some refunded" },
  { key: "cancelled", label: "Cancelled", hint: "The requester cancelled before any milestone was funded" },
];

/** The filter tabs with the totals the server counted (they ignore the active filter). */
export function finishedTabs(counts: FinishedPage["counts"]): FinishedTab[] {
  return TABS.map((t) => ({ ...t, count: t.key === "" ? counts.all : counts[t.key] }));
}

export const RESULT_TITLE: Record<FinishedResult, string> = {
  paid: "Paid",
  refunded: "Refunded",
  closed: "Split / closed",
  cancelled: "Cancelled",
};

/** The line under a task's result: what went back to the requester when that is not the whole story. */
export function resultNote(t: Pick<FinishedTask, "result" | "paidUsdg" | "refundedUsdg">): string | null {
  const returned = usdgText(t.refundedUsdg);
  if (t.result === "closed") return `${usdgText(t.paidUsdg)} paid · ${returned} returned`;
  if (t.result === "refunded") return `${returned} returned`;
  return null;
}

export interface FinishedTx {
  kind: "release" | "refund";
  label: string;
  hash: string;
  url: string;
}

/** The release and refund transactions of a task; a split settles both in the same transaction, listed once. */
export function finishedTxs(t: Pick<FinishedTask, "releaseTx" | "refundTx" | "txUrls">): FinishedTx[] {
  const out: FinishedTx[] = [];
  if (t.releaseTx && t.txUrls.release) out.push({ kind: "release", label: "Release", hash: t.releaseTx, url: t.txUrls.release });
  if (t.refundTx && t.txUrls.refund && t.refundTx !== t.releaseTx) out.push({ kind: "refund", label: "Refund", hash: t.refundTx, url: t.txUrls.refund });
  return out;
}

/** Appends a page without repeating tasks (a page fetched while another finished could overlap). */
export function appendUnique(have: readonly FinishedTask[], more: readonly FinishedTask[]): FinishedTask[] {
  const seen = new Set(have.map((t) => t.taskId));
  return [...have, ...more.filter((t) => !seen.has(t.taskId))];
}
