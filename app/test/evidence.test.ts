import { describe, expect, test } from "bun:test";
import { commitmentOf, sha256Hex, termsHashOf, toBase64, utf8, type Brief } from "@sealcove/core";
import { toEvidenceView } from "../src/evidence.ts";

const brief: Brief = {
  v: 1,
  summary: "Compare vector databases",
  spec: "Benchmark them.",
  acceptance: "Numbers reproduce.",
  verifier: null,
  milestones: [{ title: "Report", amountUsdg: "2" }],
  deadlineHours: 72,
  reviewWindowHours: 72,
  autoRelease: false,
  attachments: [],
  salt: `0x${"11".repeat(32)}`,
};
const agreementId = `0x${"ab".repeat(32)}`;
const kase = { taskId: "0123456789abcdef", milestone: 0, agreementId, termsHash: termsHashOf(commitmentOf(brief)) };
const base = { v: 1, taskId: kase.taskId, milestone: 0, agreementId };

describe("arbiter evidence is validated, never trusted", () => {
  test("a worker box without a brief still opens (this crashed the console before)", () => {
    const ev = toEvidenceView({ ...base, role: "worker", notes: "I did the work." }, kase);
    expect(ev.notes).toBe("I did the work.");
    expect(ev.brief).toBeNull();
    expect(ev.briefMatchesTerms).toBeNull();
    expect(ev.artifacts).toEqual([]);
    expect(ev.problems.join(" ")).toContain("no brief");
  });

  test("a requester box with no delivery, no reason and a mistyped brief opens with problems listed", () => {
    const ev = toEvidenceView({ ...base, role: "requester", brief: "oops", delivery: 7, reason: 42 }, kase);
    expect(ev.reason).toBe("");
    expect(ev.delivery).toBeNull();
    expect(ev.problems.length).toBe(3);
  });

  test("artifacts that are not a list, or not objects, are skipped without throwing", () => {
    const a = toEvidenceView({ ...base, role: "worker", notes: "x", artifacts: "nope" }, kase);
    expect(a.artifacts).toEqual([]);
    const b = toEvidenceView({ ...base, role: "worker", notes: "x", artifacts: [null, 5, { name: 3, url: "https://example.com/a" }] }, kase);
    expect(b.artifacts.map((x) => x.name)).toEqual(["https://example.com/a"]);
  });

  test("a link is never reported as hash-verified; inline bytes are checked", () => {
    const bytes = utf8("hello");
    const ok = { name: "a.txt", mime: "text/plain", dataB64: toBase64(bytes), sha256: sha256Hex(bytes) };
    const bad = { ...ok, sha256: sha256Hex("other") };
    const link = { name: "l", mime: "text/uri-list", url: "https://example.com/x", sha256: sha256Hex("https://example.com/x") };
    const ev = toEvidenceView({ ...base, role: "worker", notes: "x", brief, artifacts: [ok, bad, link, { name: "broken", dataB64: "***", sha256: "0x" }] }, kase);
    expect(ev.artifacts.map((a) => a.hashOk)).toEqual([true, false, null, false]);
  });

  test("the brief is compared with the on-chain terms", () => {
    expect(toEvidenceView({ ...base, role: "worker", notes: "x", brief }, kase).briefMatchesTerms).toBe(true);
    expect(toEvidenceView({ ...base, role: "worker", notes: "x", brief: { ...brief, spec: "different" } }, kase).briefMatchesTerms).toBe(false);
    expect(toEvidenceView({ ...base, role: "worker", notes: "x", brief: { summary: "no salt" } }, kase).briefMatchesTerms).toBe(false);
  });

  test("evidence about another task, milestone or agreement is rejected", () => {
    expect(() => toEvidenceView({ ...base, role: "worker", taskId: "ffffffffffffffff" }, kase)).toThrow(/different task/);
    expect(() => toEvidenceView({ ...base, role: "worker", milestone: 1 }, kase)).toThrow(/different task/);
    expect(() => toEvidenceView({ ...base, role: "worker", agreementId: `0x${"cd".repeat(32)}` }, kase)).toThrow(/different task/);
    expect(() => toEvidenceView({ v: 2, role: "worker" }, kase)).toThrow(/not a dispute evidence box/);
    expect(() => toEvidenceView(null, kase)).toThrow(/not a dispute evidence box/);
  });
});
