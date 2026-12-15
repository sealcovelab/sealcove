import { keyId, normUsdg, parseUsdg, type Category, type TaskState, type MilestoneStatus } from "@sealcove/core";

export const shortAddr = (a: string | null | undefined): string => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "—");
export const shortHash = (h: string | null | undefined): string => (h ? `${h.slice(0, 10)}…${h.slice(-6)}` : "—");

export function usdgText(v: string): string {
  try {
    return normUsdg(v);
  } catch {
    return v;
  }
}

export const nowSec = (): number => Math.floor(Date.now() / 1000);

export function relTime(unix: number | null | undefined): string {
  if (!unix) return "—";
  const d = nowSec() - unix;
  const abs = Math.abs(d);
  const fmt = (n: number, u: string) => (d >= 0 ? `${n}${u} ago` : `in ${n}${u}`);
  if (abs < 45) return d >= 0 ? "just now" : "in a moment";
  if (abs < 3600) return fmt(Math.round(abs / 60), "m");
  if (abs < 86400) return fmt(Math.round(abs / 3600), "h");
  if (abs < 86400 * 30) return fmt(Math.round(abs / 86400), "d");
  return fmtDate(unix);
}

export function fmtDate(unix: number): string {
  return new Date(unix * 1000).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "2d 4h", "3h 12m", "4m 09s", or null once passed. */
export function countdown(deadlineAt: number): string | null {
  const s = deadlineAt - nowSec();
  if (s <= 0) return null;
  const d = Math.floor(s / 86400);
  const hh = Math.floor((s % 86400) / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (d > 0) return `${d}d ${hh}h`;
  if (hh > 0) return `${hh}h ${String(mm).padStart(2, "0")}m`;
  return `${mm}m ${String(ss).padStart(2, "0")}s`;
}

export function hoursText(h: number): string {
  if (h % 24 === 0) return `${h / 24}d`;
  return `${h}h`;
}

export function bytesText(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(2)} MiB`;
}

export const CATEGORY_LABEL: Record<Category, string> = {
  research: "Research",
  code: "Code",
  data: "Data",
  content: "Content",
  ops: "Ops",
  integration: "Integration",
  other: "Other",
};

export const STATE_LABEL: Record<TaskState, string> = {
  open: "Open",
  locking: "Locking funds",
  working: "In progress",
  paid: "Paid",
  refunded: "Refunded",
  closed: "Closed",
  cancelled: "Cancelled",
};

export const MILESTONE_LABEL: Record<MilestoneStatus, string> = {
  pending: "Pending lock",
  locked: "Locked",
  delivered: "Delivered · in review",
  disputed: "Disputed",
  released: "Released",
  refunded: "Refunded",
  split: "Split by arbiter",
};

/** `Released.how` codes → plain wording. */
export const RELEASE_HOW_LABEL: Record<number, string> = {
  0: "Released by the requester",
  1: "Released by the requester (signed)",
  2: "Claimed after the review window closed",
  3: "Auto-released after the verifier attested a CI result",
  4: "Released in full by the arbiter",
};

/** Whole-hour windows read better as days: 72 → "3 days", 36 → "36 hours". */
export function hoursLong(hrs: number): string {
  if (hrs % 24 === 0) return `${hrs / 24} day${hrs === 24 ? "" : "s"}`;
  return `${hrs} hour${hrs === 1 ? "" : "s"}`;
}

/** Short, comparable fingerprint of a public sealing key: the first 8 bytes of sha256(key), in groups of four hex digits. */
export function fingerprint(pub: string | null | undefined): string {
  if (!pub) return "—";
  try {
    return (keyId(pub as `0x${string}`).slice(2, 18).match(/.{4}/g) ?? []).join(" ");
  } catch {
    return "invalid key";
  }
}

/** Sum of USDG decimal strings in atomic units. Exact (bigint): money is never added as floating point. */
export function sumAtomic(values: readonly string[]): bigint {
  return values.reduce((sum, v) => sum + parseUsdg(normUsdg(v)), 0n);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number): string => String(n).padStart(2, "0");

/** "14 Dec 2026" in UTC: the same text for every reader, whatever their locale or time zone. */
export function utcDate(unix: number): string {
  const d = new Date(unix * 1000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** "14:32 UTC". */
export function utcTime(unix: number): string {
  const d = new Date(unix * 1000);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
}
