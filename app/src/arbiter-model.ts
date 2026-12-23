import type { AppConfig } from "@sealcove/core";
import type { Metrics } from "./api.ts";
import { sameAddr } from "./state.ts";

/** Pure model behind the Arbiter page and the "register your keys" card. */

export const keysRegistered = (c: Pick<AppConfig, "arbiterKey" | "arbiterKeyPq">): boolean => !!c.arbiterKey && !!c.arbiterKeyPq;

/** Registered and signed by the arbiter wallet: only then do clients (which require the signature) seal evidence to them. */
export const keysReady = (c: Pick<AppConfig, "arbiterKey" | "arbiterKeyPq" | "arbiterKeySig">): boolean => keysRegistered(c) && !!c.arbiterKeySig;

/** The signed-in wallet is the arbiter and its sealing keys are missing or unsigned: requesters cannot open disputes yet. */
export function needsKeys(session: string | null, c: Pick<AppConfig, "arbiter" | "arbiterKey" | "arbiterKeyPq" | "arbiterKeySig">): boolean {
  return sameAddr(session, c.arbiter) && !keysReady(c);
}

export interface ChainCheck {
  state: "match" | "differs";
  text: string;
}

/** `arbiter()` as the escrow reports it against what /api/config announces. Any difference is reported, never smoothed over. */
export function compareArbiter(onChain: string, announced: string): ChainCheck {
  return sameAddr(onChain, announced)
    ? { state: "match", text: "The escrow's arbiter() is the address this server announces." }
    : { state: "differs", text: `The escrow reports a different arbiter (${onChain}) than this server announces (${announced}). Do not lock funds until you know why.` };
}

export interface DisputeFigure {
  label: string;
  value: string;
  unit?: string;
  note?: string;
}

const hours = (v: number | null): string => (v === null ? "—" : v === 0 ? "< 0.1" : v < 10 ? v.toFixed(1) : String(Math.round(v)));

/** The live record of disputes, straight from /api/metrics. Medians are "—" until there is a sample. */
export function disputeFigures(m: Pick<Metrics, "disputes" | "timing">): DisputeFigure[] {
  const d = m.disputes;
  const t = m.timing.medianDisputeToResolutionHours;
  return [
    { label: "Disputes opened", value: String(d.opened) },
    { label: "Open now", value: String(d.open), note: "waiting for a ruling" },
    { label: "Ruled by the arbiter", value: String(d.byArbiter) },
    { label: "Split rulings", value: String(d.splits), note: "money shared between both sides" },
    { label: "Fully to the agent", value: String(d.fullToWorker) },
    { label: "Fully to the requester", value: String(d.fullToRequester) },
    { label: "Expired", value: String(d.expired), note: "no ruling in 14 days: split 50/50" },
    { label: "Median time to resolve", value: hours(t), unit: t === null ? undefined : "hours", note: t === null ? "no dispute has ended yet" : "every dispute that ended, however it ended" },
  ];
}
