import { commitmentOf, fromBase64, sha256Hex, termsHashOf, type Brief } from "@sealcove/core";

/** What the arbiter console needs to know about the case an evidence box was filed under. */
export interface EvidenceCase {
  taskId: string;
  milestone: number;
  agreementId: string;
  termsHash: string;
}

/** One artifact as the arbiter console shows it, whatever the sender actually put in the box. */
export interface ArtifactView {
  name: string;
  url: string | null;
  dataB64: string | null;
  /** inline bytes match the declared sha256; null for a link (never fetched) or an artifact with no content. */
  hashOk: boolean | null;
}

/** Evidence reduced to the fields the console renders, with every missing or mistyped part defaulted. */
export interface EvidenceView {
  role: "requester" | "worker";
  reason: string;
  notes: string;
  brief: { summary: string; spec: string; acceptance: string } | null;
  /** The brief's commitment hashes to the case's on-chain termsHash. null when there is no usable brief. */
  briefMatchesTerms: boolean | null;
  delivery: { notes: string; artifacts: ArtifactView[] } | null;
  artifacts: ArtifactView[];
  /** What was missing or malformed in the box, shown above the evidence. */
  problems: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function artifactViews(raw: unknown, problems: string[], where: string): ArtifactView[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`${where}: artifacts is not a list, ignored.`);
    return [];
  }
  const out: ArtifactView[] = [];
  raw.forEach((a, i) => {
    if (!isObj(a)) {
      problems.push(`${where}: artifact ${i + 1} is not an object, skipped.`);
      return;
    }
    const url = typeof a.url === "string" ? a.url : null;
    const dataB64 = typeof a.dataB64 === "string" ? a.dataB64 : null;
    let hashOk: boolean | null = null;
    if (dataB64 !== null) {
      try {
        hashOk = sha256Hex(fromBase64(dataB64)).toLowerCase() === str(a.sha256).toLowerCase();
      } catch {
        hashOk = false;
      }
    }
    out.push({ name: str(a.name) || url || `artifact ${i + 1}`, url, dataB64, hashOk });
  });
  return out;
}

/** Validates a decrypted evidence box against the case it was filed under; throws only when it cannot be about this case. */
export function toEvidenceView(raw: unknown, k: EvidenceCase): EvidenceView {
  if (!isObj(raw) || raw.v !== 1 || (raw.role !== "requester" && raw.role !== "worker")) throw new Error("not a dispute evidence box");
  if (raw.taskId !== k.taskId || raw.milestone !== k.milestone || str(raw.agreementId).toLowerCase() !== k.agreementId.toLowerCase())
    throw new Error("the evidence is about a different task, milestone or agreement than the case it was filed under");
  const problems: string[] = [];
  let brief: EvidenceView["brief"] = null;
  let briefMatchesTerms: boolean | null = null;
  if (isObj(raw.brief)) {
    brief = { summary: str(raw.brief.summary), spec: str(raw.brief.spec), acceptance: str(raw.brief.acceptance) };
    if (!brief.summary && !brief.spec && !brief.acceptance) problems.push("The brief in this box is empty.");
    try {
      briefMatchesTerms = termsHashOf(commitmentOf(raw.brief as unknown as Brief)).toLowerCase() === k.termsHash.toLowerCase();
    } catch {
      briefMatchesTerms = false;
    }
  } else problems.push("This box has no brief, so the task cannot be checked against what was agreed.");
  const role = raw.role;
  if (role === "requester") {
    const reason = str(raw.reason);
    if (!reason.trim()) problems.push("No reason was given.");
    let delivery: EvidenceView["delivery"] = null;
    if (isObj(raw.delivery)) delivery = { notes: str(raw.delivery.notes), artifacts: artifactViews(raw.delivery.artifacts, problems, "delivery") };
    else problems.push("This box has no copy of the disputed delivery.");
    return { role, reason, notes: "", brief, briefMatchesTerms, delivery, artifacts: [], problems };
  }
  return { role, reason: "", notes: str(raw.notes), brief, briefMatchesTerms, delivery: null, artifacts: artifactViews(raw.artifacts, problems, "response"), problems };
}

