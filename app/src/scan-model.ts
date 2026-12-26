/** Shapes of the contract scanner, shared by the server and the Scan page. */
import type { Address } from "viem";

export type Impact = "High" | "Medium" | "Low";
export interface ScanFinding {
  check: string;
  impact: Impact;
  confidence: string;
  description: string;
}
export interface ScanReport {
  address: Address;
  /** Set when the address is a proxy: the code below is the implementation's. */
  implementation: Address | null;
  contract: string;
  compiler: string;
  /** Sourcify's verdict: the source reproduces the bytecode exactly, or up to metadata. */
  match: "exact" | "partial";
  /** `owner()` as read from the chain; null when the contract has no such function. */
  owner: Address | null;
  /** Functions whose names suggest they are worth asking who can call. The ABI does not say who can. */
  powers: string[];
  counts: Record<Impact | "Informational", number> | null;
  findings: ScanFinding[];
  /** Why there are no analyzer results, when the analyzer could not run. */
  analyzerError: string | null;
  scannedAt: number;
}
export type ScanState =
  | { status: "running" }
  | { status: "unverified"; implementation: Address | null }
  | { status: "failed"; error: string }
  | { status: "done"; report: ScanReport };

const POWER =
  /^(mint|mintTo|pause|unpause|freeze|unfreeze|blacklist|addToBlacklist|removeFromBlacklist|set\w*(Fee|Tax|Owner|Admin|Minter|Operator|Limit|Whitelist|Blacklist|Router|Oracle|Implementation)\w*|transferOwnership|upgradeTo|upgradeToAndCall|grantRole|enableTrading|openTrading|sweep\w*|rescue\w*|withdraw\w*|emergency\w*|excludeFrom\w*|forceTransfer|seize\w*)$/;

interface AbiItem {
  type?: string;
  name?: string;
  stateMutability?: string;
  inputs?: { type: string }[];
}

/** State-changing functions of `abi` whose names match the list above, as signatures. */
export function powersOf(abi: readonly AbiItem[]): string[] {
  return abi
    .filter((f) => f.type === "function" && f.stateMutability !== "view" && f.stateMutability !== "pure" && POWER.test(f.name ?? ""))
    .map((f) => `${f.name}(${(f.inputs ?? []).map((i) => i.type).join(",")})`)
    .sort();
}
