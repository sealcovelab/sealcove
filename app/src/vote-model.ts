import type { VoteResult, VoteStatus } from "@sealcove/core";

/** Whether this visitor can cast a vote, and if not why, so the page says what to do. */
export type VoteRight = "signed-out" | "not-holder" | "holder";

export function voteRight(status: Pick<VoteStatus, "isHolder">, signedIn: boolean): VoteRight {
  if (!signedIn) return "signed-out";
  return status.isHolder ? "holder" : "not-holder";
}

/** "1,250,000" or "1,250,000.5": whole tokens with group separators and at most two decimals (the API sends exact decimal strings). */
export function tokenText(weight: string): string {
  const [whole = "0", frac = ""] = weight.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ",");
  const cents = frac.slice(0, 2).replace(/0+$/, "");
  return cents ? `${grouped}.${cents}` : grouped;
}

export interface ResultRow {
  choice: string;
  title: string;
  voters: number;
  weight: string;
  /** Share of the week's total weight, 0–100, one decimal. */
  percent: number;
  /** Shares the top weight (and it is above zero): a tie marks every tied choice. */
  leading: boolean;
}

/** The rows of a closed week for display: percentages of the total weight and the leading choice(s). */
export function resultRows(result: VoteResult): ResultRow[] {
  const total = Number(result.totalWeight);
  const top = Math.max(0, ...result.tally.map((t) => Number(t.weight)));
  return result.tally.map((t) => {
    const w = Number(t.weight);
    return {
      choice: t.choice,
      title: t.title,
      voters: t.voters,
      weight: t.weight,
      percent: total > 0 ? Math.round((w / total) * 1000) / 10 : 0,
      leading: top > 0 && w === top,
    };
  });
}
