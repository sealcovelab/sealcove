import { keccak256, toBytes } from "viem";
import { type Hex, randomHex, isHex } from "./bytes.ts";
import type { PublicTask, Receipt } from "./types.ts";

export type VerifierKind = "manual" | "url" | "test" | "ci";
export interface Verifier {
  kind: VerifierKind;
  ref: string;
}

export interface Attachment {
  name: string;
  mime: string;
  dataB64: string;
}

export interface Brief {
  v: 1;
  summary: string;
  spec: string;
  acceptance: string;
  verifier: Verifier | null;
  milestones: { title: string; amountUsdg: string }[];
  deadlineHours: number;
  /** Review window after a delivery, 1–336 hours (default 72). Public on the task and part of the commitment. */
  reviewWindowHours: number;
  /** Whether the SeaLCove verifier key may release a delivery against an attestation. Public and committed. */
  autoRelease: boolean;
  attachments: Attachment[];
  salt: Hex;
}

export interface DeliveryArtifact {
  name: string;
  mime: string;
  dataB64?: string;
  url?: string;
  sha256: Hex;
}

export interface Delivery {
  v: 1;
  milestone: number;
  notes: string;
  artifacts: DeliveryArtifact[];
}

export const MAX_ATTACHMENT_BYTES = 256 * 1024;

/** Deterministic JSON: object keys sorted, no whitespace. Rejects values JSON cannot round-trip. */
export function canonicalJSON(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new Error("canonicalJSON: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
      const entries = Object.keys(value as object)
        .sort()
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .map((k) => `${JSON.stringify(k)}:${canonicalJSON((value as Record<string, unknown>)[k])}`);
      return `{${entries.join(",")}}`;
    }
    default:
      throw new Error(`canonicalJSON: unsupported ${typeof value}`);
  }
}

export const newSalt = (): Hex => randomHex(32);

export function commitmentOf(brief: Brief): Hex {
  if (!isHex(brief.salt, 32)) throw new Error("brief salt must be 32 bytes");
  const { salt, ...rest } = brief;
  return keccak256(toBytes(`sealcove-terms:v1:${canonicalJSON(rest)}${salt}`));
}

/** The hash the payee commits on-chain when delivering: binds the artifact, the note and the verifier outcome. */
export function receiptHashOf(receipt: Pick<Receipt, "artifactHash" | "note" | "verifier">): Hex {
  const { artifactHash, note, verifier } = receipt;
  return keccak256(toBytes(`sealcove-receipt:v1:${canonicalJSON({ artifactHash, note, verifier })}`));
}

export function termsHashOf(commitment: Hex): Hex {
  return keccak256(toBytes(`sealcove:${commitment.toLowerCase()}`));
}

/** Normalise a decimal USDG string so "5", "5.0" and "5.000000" compare equal. */
export function normUsdg(v: string): string {
  if (!/^\d+(\.\d{1,6})?$/.test(v)) throw new Error(`invalid USDG amount: ${v}`);
  const [i, f = ""] = v.split(".");
  const frac = f.replace(/0+$/, "");
  return `${BigInt(i!).toString()}${frac ? `.${frac}` : ""}`;
}

/** Throws unless an opened brief is exactly the one the public task commits to. */
export function checkBriefAgainstTask(
  brief: Brief,
  task: Pick<PublicTask, "summary" | "deadlineHours" | "reviewWindowHours" | "autoRelease" | "commitment" | "milestones">,
): void {
  if (brief.v !== 1) throw new Error("brief: unknown version");
  if (brief.summary !== task.summary) throw new Error("brief: summary differs from the public task");
  if (brief.deadlineHours !== task.deadlineHours) throw new Error("brief: deadline differs from the public task");
  if (brief.reviewWindowHours !== task.reviewWindowHours) throw new Error("brief: review window differs from the public task");
  if (brief.autoRelease !== task.autoRelease) throw new Error("brief: auto-release differs from the public task");
  if (brief.milestones.length !== task.milestones.length) throw new Error("brief: milestone count differs");
  brief.milestones.forEach((m, i) => {
    if (normUsdg(m.amountUsdg) !== normUsdg(task.milestones[i]!.amountUsdg)) {
      throw new Error(`brief: milestone ${i + 1} amount differs from the public task`);
    }
  });
  if (commitmentOf(brief).toLowerCase() !== task.commitment.toLowerCase()) {
    throw new Error("brief: commitment does not match the task");
  }
}
