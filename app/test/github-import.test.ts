import { describe, expect, test } from "bun:test";
import { MAX_ISSUE_BODY_CHARS, issueApiUrl, issueDraft, issueFetchError, parseIssueParam, parseIssueRef } from "../src/github-import.ts";

const ref = { owner: "octo", repo: "hello.world", number: 42 };
const lim = { summaryMin: 10, summaryMax: 200 };

const issue = (o: Record<string, unknown> = {}) => ({ title: "Crash when the config file is empty", body: "Steps to reproduce.", ...o });
const draftOf = (raw: unknown) => {
  const r = issueDraft(ref, raw, lim);
  if (!r.ok) throw new Error(r.error);
  return r.draft;
};

describe("parseIssueRef", () => {
  test("accepts an issue URL or owner/repo#n", () => {
    for (const input of [
      "https://github.com/octo/hello.world/issues/42",
      "  https://github.com/octo/hello.world/issues/42/\n",
      "https://github.com/octo/hello.world/issues/42#issuecomment-1",
      "https://github.com/octo/hello.world/issues/42?notification=1",
      "octo/hello.world#42",
    ])
      expect(parseIssueRef(input), input).toEqual(ref);
    expect(parseIssueRef("octo/.github#1")).toEqual({ owner: "octo", repo: ".github", number: 1 });
  });

  test("refuses other hosts, path tricks and anything that is not an issue", () => {
    for (const input of [
      "",
      "http://github.com/octo/repo/issues/1",
      "https://github.com.evil.example/octo/repo/issues/1",
      "https://evil.example/github.com/octo/repo/issues/1",
      "https://github.com@evil.example/octo/repo/issues/1",
      "https://user@github.com/octo/repo/issues/1",
      "https://github.com:8443/octo/repo/issues/1",
      "https://api.github.com/repos/octo/repo/issues/1",
      "https://github.com/octo/repo/pull/1",
      "https://github.com/octo/repo/issues/1/../2",
      "https://github.com/octo/../issues/1",
      "https://github.com/octo/%2e%2e/issues/1",
      "https://github.com\\octo\\repo\\issues\\1",
      "octo/..#1",
      "octo/.#1",
      "../repo#1",
      "octo/repo/extra#1",
      "octo/repo#0",
      "octo/repo#-1",
      "octo/repo#1e3",
      "octo/repo#1 and more",
      "octo/re po#1",
      "octo/repo/1",
    ])
      expect(parseIssueRef(input), input).toBeNull();
  });

  test("the deep link form is owner/repo/n and nothing looser", () => {
    expect(parseIssueParam("octo/hello.world/42")).toEqual(ref);
    for (const input of ["octo/../42", "octo/./42", "octo/repo/42/", "/octo/repo/42", "octo/repo#42", "octo/repo/x", "https://github.com/octo/repo/issues/1"])
      expect(parseIssueParam(input), input).toBeNull();
  });

  test("the request goes to api.github.com", () => {
    expect(issueApiUrl(ref)).toBe("https://api.github.com/repos/octo/hello.world/issues/42");
  });
});

describe("issueDraft", () => {
  test("maps an issue to the form's fields and leaves the price to the requester", () => {
    const d = draftOf(issue());
    expect(d.summary).toBe("Crash when the config file is empty");
    expect(d.category).toBe("code");
    expect(d.spec).toContain("https://github.com/octo/hello.world/issues/42");
    expect(d.spec).toContain("Repository: https://github.com/octo/hello.world");
    expect(d.spec).toContain("Steps to reproduce.");
    expect(d.milestones).toHaveLength(1);
    expect(d.milestones[0]!.amountUsdg).toBe("");
    expect(d.milestones[0]!.title).not.toBe("");
    expect([d.deadlineHours, d.reviewWindowHours, d.autoRelease, d.verifier]).toEqual([168, 72, false, null]);
  });

  test("keeps the summary within 10–200 characters", () => {
    for (const title of ["Fix", "", "   "]) {
      const { summary } = draftOf(issue({ title }));
      expect(summary.length).toBeGreaterThanOrEqual(10);
      expect(summary).toContain("octo/hello.world#42");
    }
    const long = draftOf(issue({ title: "word ".repeat(80) })).summary;
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long.endsWith("…")).toBe(true);
    // An emoji on the cut is dropped whole, not halved.
    const emoji = draftOf(issue({ title: `${"a".repeat(198)}😀 tail` })).summary;
    expect(emoji).toBe(`${"a".repeat(198)}…`);
  });

  test("takes acceptance from task-list items, not from comments or code", () => {
    const body = [
      "Intro",
      "<!-- - [ ] template hint -->",
      "- [ ] handles an empty file",
      "  * [x] prints the path",
      "1. [ ] exits with code 2",
      "```md",
      "- [ ] inside code",
      "```",
      "- plain bullet",
    ].join("\r\n");
    expect(draftOf(issue({ body })).acceptance).toBe("- handles an empty file\n- prints the path\n- exits with code 2");
  });

  test("an issue with no body gets a default acceptance", () => {
    for (const body of [null, "", undefined]) {
      const d = draftOf(issue({ body }));
      expect(d.acceptance).toContain("resolves the GitHub issue");
      expect(d.spec).toContain("The issue has no description.");
    }
  });

  test("cuts a huge body and many task items", () => {
    const d = draftOf(issue({ body: `${"- [ ] step\n".repeat(200)}${"x".repeat(100_000)}` }));
    expect(d.spec.length).toBeLessThan(MAX_ISSUE_BODY_CHARS + 1_000);
    expect(d.spec).toContain("cut here");
    expect(d.acceptance.split("\n")).toHaveLength(50);
  });

  test("refuses a pull request and an answer that is not an issue", () => {
    const pr = issueDraft(ref, issue({ pull_request: { url: "https://api.github.com/repos/octo/hello.world/pulls/42" } }), lim);
    expect(pr).toEqual({ ok: false, error: expect.stringContaining("pull request") });
    for (const raw of [null, "text", { message: "Not Found" }]) expect(issueDraft(ref, raw, lim).ok).toBe(false);
  });
});

describe("issueFetchError", () => {
  const now = 1_000_000_000_000;
  const msg = (status: number, headers: Record<string, string> = {}) => issueFetchError(ref, status, new Headers(headers), now);

  test("says whether the issue is missing or the limit is used up", () => {
    expect(msg(404)).toContain("no public issue octo/hello.world#42");
    expect(msg(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 600) })).toContain("in about 10 minutes");
    expect(msg(429, { "retry-after": "30" })).toContain("in about 1 minute,");
    expect(msg(429)).toContain("Try again later");
    expect(msg(403, { "x-ratelimit-remaining": "12" })).not.toContain("rate limit");
  });
});
