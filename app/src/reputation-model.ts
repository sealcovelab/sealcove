import type { ReputationIndex } from "@sealcove/core";

/** Pure model behind the Reputation page. */

export type ReputationMode =
  /** This server writes no feedback at all. */
  | "off"
  /** The registry could not be read: no numbers are shown. */
  | "unavailable"
  /** No worker of this market has used an ERC-8004 agent id yet. */
  | "no-agents"
  /** Agents exist; none has feedback written yet. */
  | "no-feedback"
  | "ready";

export function reputationMode(r: Pick<ReputationIndex, "enabled" | "available" | "agents">): ReputationMode {
  if (!r.enabled) return "off";
  if (!r.available) return "unavailable";
  if (r.agents.length === 0) return "no-agents";
  if (r.agents.every((a) => !a.lines)) return "no-feedback";
  return "ready";
}

/** "2500000" → "2,500,000 atomic units" (a USDG amount times a million), exactly as written on chain. */
export function atomicText(value: string): string {
  return `${value.replace(/\B(?=(\d{3})+(?!\d))/g, ",")} atomic units`;
}

/** The task a feedback line belongs to, as an app route; null when the relayer's transaction is not one of our milestones. */
export function lineProofRoute(l: { taskId: string | null }): string | null {
  return l.taskId ? `/proof/${l.taskId}` : null;
}
