/** The delivery check's shared shapes, and what of a delivery is sent to it. The server imports the types and limits. */
import { fromBase64, type Delivery } from "@sealcove/core";

export const CHECK_LIMITS = { spec: 8000, acceptance: 4000, delivery: 40_000 } as const;

export type CheckStatus = "met" | "not_met" | "unclear";
export interface CheckResult {
  criteria: { criterion: string; status: CheckStatus; reason: string }[];
  summary: string;
  /** The delivery contains text that tries to steer the reviewer. */
  manipulation: boolean;
}
export interface CheckRequest {
  milestone: number;
  title: string;
  spec: string;
  acceptance: string;
  delivery: string;
}

const TEXT_MIME = /^(text\/|application\/(json|xml|yaml|x-yaml|toml|javascript|typescript)\b)/i;
const TEXT_NAME = /\.(md|txt|csv|json|ya?ml|toml|sol|ts|js|py|rs|go|sh|html|css|diff|patch)$/i;

/**
 * The notes and the text attachments of a delivery as one string. `skipped` names what the model will not see: links
 * (never fetched), binary files, and files whose bytes do not match their declared hash.
 */
export function deliveryText(d: Delivery, artifactOk: (boolean | null)[]): { text: string; skipped: string[]; truncated: boolean } {
  const parts = d.notes.trim() ? [`Notes:\n${d.notes.trim()}`] : [];
  const skipped: string[] = [];
  d.artifacts.forEach((a, i) => {
    if (artifactOk[i] === true && a.dataB64 !== undefined && (TEXT_MIME.test(a.mime) || TEXT_NAME.test(a.name))) {
      try {
        parts.push(`File ${a.name}:\n${new TextDecoder("utf-8", { fatal: true }).decode(fromBase64(a.dataB64))}`);
        return;
      } catch {
        /* not UTF-8 after all */
      }
    }
    skipped.push(a.url ?? a.name);
  });
  const text = parts.join("\n\n");
  return { text: text.slice(0, CHECK_LIMITS.delivery), skipped, truncated: text.length > CHECK_LIMITS.delivery };
}
