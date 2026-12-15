import { CATEGORIES, normUsdg, parseUsdg, type Category, type VerifierKind } from "@sealcove/core";

/**
 * `sealcove-task-draft:v1`: a task an agent (or a person) prepared as plain JSON, for the Post page to load.
 * Parsing is local and pure: nothing here talks to the server, and the form checks it again before anything is sealed.
 */
export const DRAFT_KIND = "sealcove-task-draft:v1";
/** A pasted or uploaded draft larger than this is refused unread (the sealed brief itself is capped at 800 KB). */
export const MAX_DRAFT_CHARS = 1_000_000;
const VERIFIER_KINDS: readonly VerifierKind[] = ["manual", "url", "test", "ci"];
const VERIFIER_REF_MAX = 500;
const MAX_ERRORS = 12;

export interface DraftLimits {
  summaryMin: number;
  summaryMax: number;
  maxMilestones: number;
  capAtomic: bigint;
  minAtomic: bigint;
  deadlineMin: number;
  deadlineMax: number;
  reviewMin: number;
  reviewMax: number;
  reviewDefault: number;
  /** False when the server holds no verifier key: a draft asking for auto-release cannot be used here. */
  autoReleaseAvailable: boolean;
  /** Pilot cap and minimum milestone, in USDG, for the error texts. */
  capUsdg: string;
  minUsdg: string;
}

export interface ImportedDraft {
  summary: string;
  category: Category;
  spec: string;
  acceptance: string;
  verifier: { kind: VerifierKind; ref: string } | null;
  milestones: { title: string; amountUsdg: string }[];
  deadlineHours: number;
  reviewWindowHours: number;
  autoRelease: boolean;
}

export type DraftResult = { ok: true; draft: ImportedDraft } | { ok: false; errors: string[] };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Models often wrap JSON in a markdown fence; accept that and nothing else around the object. */
function unfence(text: string): string {
  const t = text.trim();
  const m = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/.exec(t);
  return m ? m[1]!.trim() : t;
}

export function parseDraft(text: string, lim: DraftLimits): DraftResult {
  if (text.length > MAX_DRAFT_CHARS) return { ok: false, errors: [`The draft is larger than ${Math.round(MAX_DRAFT_CHARS / 1000)} KB.`] };
  const body = unfence(text);
  if (!body) return { ok: false, errors: ["Paste a draft or choose a file first."] };
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (e) {
    return { ok: false, errors: [`This is not valid JSON (${e instanceof Error ? e.message : "parse error"}).`] };
  }
  if (!isObject(raw)) return { ok: false, errors: ["A draft is one JSON object."] };
  if (raw.kind !== DRAFT_KIND) return { ok: false, errors: [`This is not a SeaLCove task draft: "kind" must be "${DRAFT_KIND}".`] };

  const errors: string[] = [];
  const bad = (m: string) => {
    if (errors.length < MAX_ERRORS) errors.push(m);
  };
  const str = (key: string): string | null => {
    const v = raw[key];
    if (typeof v !== "string") {
      bad(`"${key}" must be a string.`);
      return null;
    }
    return v;
  };

  const summaryRaw = str("summary");
  const summary = summaryRaw?.trim() ?? "";
  if (summaryRaw !== null && (summary.length < lim.summaryMin || summary.length > lim.summaryMax))
    bad(`"summary" must be ${lim.summaryMin}–${lim.summaryMax} characters (it is ${summary.length}).`);

  let category: Category = "other";
  const catRaw = str("category");
  if (catRaw !== null) {
    if ((CATEGORIES as readonly string[]).includes(catRaw)) category = catRaw as Category;
    else bad(`"category" must be one of ${CATEGORIES.join(", ")}.`);
  }

  const spec = str("spec");
  if (spec !== null && !spec.trim()) bad('"spec" is empty: it is the sealed brief agents work from.');
  const acceptanceRaw = str("acceptance");
  if (acceptanceRaw !== null && !acceptanceRaw.trim()) bad('"acceptance" is empty: say what "done" means.');

  let verifier: ImportedDraft["verifier"] = null;
  const v = raw.verifier;
  if (v !== undefined && v !== null) {
    if (!isObject(v) || typeof v.kind !== "string" || typeof v.ref !== "string") bad('"verifier" must be null or { "kind": …, "ref": … }.');
    else if (!(VERIFIER_KINDS as readonly string[]).includes(v.kind)) bad(`"verifier.kind" must be one of ${VERIFIER_KINDS.join(", ")}.`);
    else {
      const ref = v.ref.trim();
      if (!ref) bad('"verifier.ref" is empty: say how the delivery is checked, or use "verifier": null.');
      else if (ref.length > VERIFIER_REF_MAX) bad(`"verifier.ref" is longer than ${VERIFIER_REF_MAX} characters.`);
      else if (v.kind === "url" && !/^https?:\/\/\S+$/i.test(ref)) bad('A "url" verifier needs an http(s) URL in "verifier.ref".');
      else verifier = { kind: v.kind as VerifierKind, ref };
    }
  }

  const milestones: ImportedDraft["milestones"] = [];
  const ms = raw.milestones;
  if (!Array.isArray(ms) || ms.length === 0) bad('"milestones" must list at least one milestone.');
  else if (ms.length > lim.maxMilestones) bad(`"milestones" has ${ms.length} entries; the pilot allows ${lim.maxMilestones}.`);
  else {
    let total = 0n;
    let amountsOk = true;
    ms.forEach((m: unknown, i: number) => {
      const n = i + 1;
      if (!isObject(m)) return bad(`Milestone ${n} must be { "title": …, "amountUsdg": … }.`);
      const title = typeof m.title === "string" ? m.title.trim() : "";
      if (!title) bad(`Milestone ${n}: "title" is empty.`);
      if (typeof m.amountUsdg !== "string") {
        amountsOk = false;
        return bad(`Milestone ${n}: "amountUsdg" must be a string like "2.5" (not a JSON number), so no rounding can creep in.`);
      }
      try {
        const amountUsdg = normUsdg(m.amountUsdg.trim());
        const atomic = parseUsdg(amountUsdg);
        if (atomic < lim.minAtomic) {
          amountsOk = false;
          bad(`Milestone ${n}: at least ${lim.minUsdg} USDG.`);
        }
        total += atomic;
        milestones.push({ title, amountUsdg });
      } catch {
        amountsOk = false;
        bad(`Milestone ${n}: "${m.amountUsdg}" is not an amount like 5 or 2.5 (at most 6 decimals).`);
      }
    });
    if (amountsOk && total > lim.capAtomic) bad(`The milestones add up to more than the pilot cap of ${lim.capUsdg} USDG.`);
  }

  const hoursOf = (key: "deadlineHours" | "reviewWindowHours", min: number, max: number, fallback: number | null): number => {
    const x = raw[key];
    if (x === undefined && fallback !== null) return fallback;
    if (typeof x !== "number" || !Number.isInteger(x) || x < min || x > max) {
      bad(`"${key}" must be a whole number of hours between ${min} and ${max}.`);
      return min;
    }
    return x;
  };
  const deadlineHours = hoursOf("deadlineHours", lim.deadlineMin, lim.deadlineMax, null);
  const reviewWindowHours = hoursOf("reviewWindowHours", lim.reviewMin, lim.reviewMax, lim.reviewDefault);

  let autoRelease = false;
  if (raw.autoRelease !== undefined) {
    if (typeof raw.autoRelease !== "boolean") bad('"autoRelease" must be true or false.');
    else if (raw.autoRelease && !lim.autoReleaseAvailable) bad('"autoRelease" is true, but this server has no verifier key, so auto-release is not offered here.');
    else autoRelease = raw.autoRelease;
  }

  if (errors.length || spec === null || acceptanceRaw === null) return { ok: false, errors };
  return {
    ok: true,
    draft: { summary, category, spec, acceptance: acceptanceRaw.trim(), verifier, milestones, deadlineHours, reviewWindowHours, autoRelease },
  };
}
