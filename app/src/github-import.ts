import type { ImportedDraft } from "./draft-import.ts";

/**
 * A public GitHub issue as a task draft. Pure: the Post page does the fetching, from the browser to api.github.com,
 * and the person reads and edits every field before anything is sealed.
 */
export interface IssueRef {
  owner: string;
  repo: string;
  number: number;
}

const OWNER = "[A-Za-z0-9][A-Za-z0-9_-]{0,38}";
// "." and ".." are no repository names, and in a request path they would climb out of it.
const REPO = "(?!\\.{1,2}[#/])[A-Za-z0-9._-]{1,100}";
const NUMBER = "[1-9]\\d{0,9}";
/** The raw text is matched, never a parsed URL: URL parsing would quietly normalise `..` and backslashes. */
const URL_FORM = new RegExp(`^https://github\\.com/(${OWNER})/(${REPO})/issues/(${NUMBER})/?(?:[?#]\\S*)?$`);
const SHORT_FORM = new RegExp(`^(${OWNER})/(${REPO})#(${NUMBER})$`);
const LINK_FORM = new RegExp(`^(${OWNER})/(${REPO})/(${NUMBER})$`);

/** The first form that matches; every form captures owner, repository and number, in that order. */
function matchIssue(text: string, ...forms: RegExp[]): IssueRef | null {
  for (const form of forms) {
    const m = form.exec(text);
    if (m) return { owner: m[1]!, repo: m[2]!, number: Number(m[3]) };
  }
  return null;
}

/** What a person types: an issue URL or `owner/repo#123`. */
export const parseIssueRef = (input: string): IssueRef | null => matchIssue(input.trim(), URL_FORM, SHORT_FORM);

/** The deep link's `?github=owner/repo/123`. */
export const parseIssueParam = (value: string): IssueRef | null => matchIssue(value, LINK_FORM);

export const issueName = (r: IssueRef): string => `${r.owner}/${r.repo}#${r.number}`;
export const issueApiUrl = (r: IssueRef): string => `https://api.github.com/repos/${r.owner}/${r.repo}/issues/${r.number}`;

/** GitHub allows 65,536 characters; this leaves the sealed box (800 KB) room for the form's 256 KiB of attachments. */
export const MAX_ISSUE_BODY_CHARS = 30_000;
const MAX_CRITERIA = 50;
const MAX_CRITERION_CHARS = 500;
const DEFAULT_ACCEPTANCE = "The delivery resolves the GitHub issue linked in the spec, and says what was changed and how to check it.";

/** Cuts to `max` UTF-16 units without leaving half of a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** Markdown task-list items (`- [ ] …`), leaving out those in HTML comments (issue templates) and code blocks. */
function taskItems(body: string): string[] {
  const items: string[] = [];
  let fence = "";
  for (const line of body.replace(/<!--[\s\S]*?(?:-->|$)/g, "").split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark.startsWith(fence)) fence = "";
      continue;
    }
    if (fence) continue;
    const item = /^\s*(?:[-*+]|\d{1,9}[.)])\s+\[[ xX]\]\s+(\S.*)$/.exec(line)?.[1];
    if (item && items.push(clip(item.trimEnd(), MAX_CRITERION_CHARS)) === MAX_CRITERIA) break;
  }
  return items;
}

export type IssueResult = { ok: true; draft: ImportedDraft } | { ok: false; error: string };

/** `raw` is the JSON of `GET /repos/{owner}/{repo}/issues/{n}`. The amount stays empty: the requester sets the price. */
export function issueDraft(ref: IssueRef, raw: unknown, lim: { summaryMin: number; summaryMax: number }): IssueResult {
  const issue = (typeof raw === "object" && raw !== null ? raw : {}) as { title?: unknown; body?: unknown; pull_request?: unknown };
  if (typeof issue.title !== "string") return { ok: false, error: "GitHub's answer is not an issue." };
  const name = issueName(ref);
  if (issue.pull_request) return { ok: false, error: `${name} is a pull request. Only issues can be imported.` };

  const title = issue.title.replace(/\s+/g, " ").trim();
  let summary = title;
  if (summary.length < lim.summaryMin) summary = title ? `${title} (GitHub issue ${name})` : `GitHub issue ${name}`;
  if (summary.length > lim.summaryMax) summary = `${clip(summary, lim.summaryMax - 1).trimEnd()}…`;

  const body = typeof issue.body === "string" ? issue.body.replace(/\r\n?/g, "\n").trim() : "";
  const repo = `https://github.com/${ref.owner}/${ref.repo}`;
  const spec = [
    `Resolve this GitHub issue.\n\n- Issue: ${repo}/issues/${ref.number}\n- Repository: ${repo}`,
    `## ${clip(title, MAX_CRITERION_CHARS) || name}`,
    clip(body, MAX_ISSUE_BODY_CHARS) || "The issue has no description.",
    ...(body.length > MAX_ISSUE_BODY_CHARS ? ["_The issue text is cut here. Read the rest at the issue link above._"] : []),
  ].join("\n\n");
  const criteria = taskItems(body);

  return {
    ok: true,
    draft: {
      summary,
      category: "code",
      spec,
      acceptance: criteria.length ? criteria.map((c) => `- ${c}`).join("\n") : DEFAULT_ACCEPTANCE,
      verifier: null,
      milestones: [{ title: `Resolve ${name}`, amountUsdg: "" }],
      deadlineHours: 168,
      reviewWindowHours: 72,
      autoRelease: false,
    },
  };
}

/** Why GitHub refused the request, in words for the person who asked. `now` is in milliseconds. */
export function issueFetchError(ref: IssueRef, status: number, headers: { get(name: string): string | null }, now: number): string {
  if (status === 404) return `GitHub has no public issue ${issueName(ref)}. Check the link; private repositories cannot be imported.`;
  if (status === 410) return `${issueName(ref)} was deleted, or the repository has issues turned off.`;
  const retryAfter = Number(headers.get("retry-after"));
  if (status === 429 || (status === 403 && (retryAfter > 0 || headers.get("x-ratelimit-remaining") === "0"))) {
    const seconds = retryAfter > 0 ? retryAfter : Number(headers.get("x-ratelimit-reset")) - now / 1000;
    const minutes = Math.ceil(seconds / 60);
    const when = minutes > 0 ? `in about ${minutes} minute${minutes === 1 ? "" : "s"}` : "later";
    return `GitHub is rate limiting anonymous requests from your network. Try again ${when}, or paste the issue text into the spec yourself.`;
  }
  return `GitHub answered ${status}. Try again, or paste the issue text into the spec yourself.`;
}
