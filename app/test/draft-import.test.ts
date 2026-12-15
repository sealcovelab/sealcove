import { describe, expect, test } from "bun:test";
import { parseUsdg } from "@sealcove/core";
import { DRAFT_KIND, parseDraft, type DraftLimits } from "../src/draft-import.ts";

const lim: DraftLimits = {
  summaryMin: 10,
  summaryMax: 200,
  maxMilestones: 5,
  capAtomic: parseUsdg("50"),
  minAtomic: parseUsdg("0.5"),
  deadlineMin: 1,
  deadlineMax: 720,
  reviewMin: 1,
  reviewMax: 336,
  reviewDefault: 72,
  autoReleaseAvailable: true,
  capUsdg: "50",
  minUsdg: "0.5",
};

const draft = (o: Record<string, unknown> = {}) => ({
  kind: DRAFT_KIND,
  summary: "Compare three vector databases",
  category: "research",
  spec: "## Scope\nBenchmark them.",
  acceptance: "A table with numbers.",
  verifier: { kind: "manual", ref: "I read the table" },
  milestones: [{ title: "Table", amountUsdg: "2.50" }, { title: "Write-up", amountUsdg: "1" }],
  deadlineHours: 72,
  reviewWindowHours: 48,
  autoRelease: false,
  ...o,
});
const run = (o: Record<string, unknown> = {}, l: DraftLimits = lim) => parseDraft(JSON.stringify(draft(o)), l);
const errors = (r: ReturnType<typeof parseDraft>) => (r.ok ? [] : r.errors);

describe("draft import", () => {
  test("a valid draft maps to form fields; amounts are normalised as decimal text", () => {
    const r = run();
    expect(r).toEqual({
      ok: true,
      draft: {
        summary: "Compare three vector databases",
        category: "research",
        spec: "## Scope\nBenchmark them.",
        acceptance: "A table with numbers.",
        verifier: { kind: "manual", ref: "I read the table" },
        milestones: [{ title: "Table", amountUsdg: "2.5" }, { title: "Write-up", amountUsdg: "1" }],
        deadlineHours: 72,
        reviewWindowHours: 48,
        autoRelease: false,
      },
    });
  });

  test("optional fields default as documented: no verifier, the default review window, no auto-release", () => {
    const r = parseDraft(JSON.stringify({ ...draft(), verifier: undefined, reviewWindowHours: undefined, autoRelease: undefined }), lim);
    expect(r.ok && r.draft).toMatchObject({ verifier: null, reviewWindowHours: 72, autoRelease: false });
    expect((run({ verifier: null }) as { ok: true; draft: { verifier: unknown } }).draft.verifier).toBeNull();
  });

  test("a fenced block from a chat is accepted; prose around it is not", () => {
    const body = JSON.stringify(draft());
    expect(parseDraft("```json\n" + body + "\n```", lim).ok).toBe(true);
    expect(parseDraft("Here is your draft:\n" + body, lim).ok).toBe(false);
  });

  test("not JSON, not an object, wrong kind, empty, oversized", () => {
    expect(errors(parseDraft("{nope", lim))[0]).toContain("not valid JSON");
    expect(errors(parseDraft("[1]", lim))).toEqual(["A draft is one JSON object."]);
    expect(errors(run({ kind: "sealcove-task-draft:v2" }))[0]).toContain(DRAFT_KIND);
    expect(errors(parseDraft("   ", lim))[0]).toContain("Paste a draft");
    expect(errors(parseDraft("x".repeat(1_000_001), lim))[0]).toContain("larger than");
  });

  test("every form limit is enforced and every problem is reported at once", () => {
    const r = run({
      summary: "short",
      category: "magic",
      spec: "  ",
      acceptance: "",
      verifier: { kind: "url", ref: "ftp://x" },
      milestones: [{ title: "", amountUsdg: "0.1" }, { title: "b", amountUsdg: "1.1234567" }, { title: "c", amountUsdg: 3 }],
      deadlineHours: 0,
      reviewWindowHours: 400,
      autoRelease: "yes",
    });
    const e = errors(r).join("\n");
    for (const needle of ["summary", "category", "spec", "acceptance", "url", "Milestone 1", "Milestone 2", "Milestone 3", "deadlineHours", "reviewWindowHours", "autoRelease"]) expect(e).toContain(needle);
    expect(e).toContain("not a JSON number");
  });

  test("summary, milestone count, total and hours at their edges", () => {
    expect(run({ summary: "x".repeat(10) }).ok).toBe(true);
    expect(run({ summary: "x".repeat(9) }).ok).toBe(false);
    expect(run({ summary: "x".repeat(200) }).ok).toBe(true);
    expect(run({ summary: "x".repeat(201) }).ok).toBe(false);
    const five = Array.from({ length: 5 }, (_, i) => ({ title: `m${i}`, amountUsdg: "10" }));
    expect(run({ milestones: five }).ok).toBe(true);
    expect(errors(run({ milestones: [...five, { title: "m6", amountUsdg: "1" }] }))[0]).toContain("allows 5");
    expect(errors(run({ milestones: [{ title: "a", amountUsdg: "25" }, { title: "b", amountUsdg: "25.000001" }] }))[0]).toContain("pilot cap of 50");
    expect(run({ milestones: [{ title: "a", amountUsdg: "50" }] }).ok).toBe(true);
    expect(run({ milestones: [{ title: "a", amountUsdg: "0.5" }] }).ok).toBe(true);
    expect(run({ milestones: [] }).ok).toBe(false);
    expect(run({ deadlineHours: 720 }).ok).toBe(true);
    expect(run({ deadlineHours: 721 }).ok).toBe(false);
    expect(run({ deadlineHours: 1.5 }).ok).toBe(false);
    expect(run({ reviewWindowHours: 336 }).ok).toBe(true);
    expect(run({ reviewWindowHours: 337 }).ok).toBe(false);
  });

  test("auto-release needs a server that offers it; a verifier needs a reference", () => {
    expect(run({ autoRelease: true }).ok).toBe(true);
    expect(errors(run({ autoRelease: true }, { ...lim, autoReleaseAvailable: false }))[0]).toContain("no verifier key");
    expect(errors(run({ verifier: { kind: "ci", ref: "  " } }))[0]).toContain("verifier.ref");
    expect(errors(run({ verifier: { kind: "magic", ref: "x" } }))[0]).toContain("verifier.kind");
    expect(run({ verifier: { kind: "url", ref: "https://ci.example/run/1" } }).ok).toBe(true);
  });
});
