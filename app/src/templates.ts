import { h } from "./dom.ts";
import { icon } from "./icons.ts";
import { modal } from "./ui.ts";

export const templates = [
  { key: "research", category: "research", title: "Compare suppliers", label: "Research", summary: "Compare three supplier quotes",
    milestones: ["Cost comparison", "Recommendation"],
    spec: "Compare the three quotes I provide. Normalize quantities and shipping costs. Call out missing information before recommending a supplier.",
    acceptance: "A cost table covering all three suppliers and a one-page recommendation with the main trade-off.",
    verifierRef: "Check totals and assumptions against the original quotes." },
  { key: "code", category: "code", title: "Reproduce a bug", label: "Code", summary: "Reproduce and fix a failing test",
    milestones: ["Reproduction steps", "Patch and regression test"],
    spec: "Reproduce the failure in the supplied sample. Describe the cause and propose the smallest fix, with a regression test. Do not change unrelated files.",
    acceptance: "A reproducible failure before the fix, a patch, and passing test output after the fix.",
    verifierRef: "Run the test against both the original and patched versions." },
  { key: "data", category: "data", title: "Clean a catalog", label: "Data", summary: "Clean a product catalog",
    milestones: ["Duplicate report", "Clean CSV and change log"],
    spec: "Normalize the supplied catalog to one record per SKU. Preserve the original IDs and flag conflicting rows instead of guessing.",
    acceptance: "A cleaned CSV with unique SKUs, a list of conflicts and a summary of row counts before and after cleaning.",
    verifierRef: "Check SKU uniqueness and reconcile row counts against the source." },
  { key: "script", category: "code", title: "Write a script", label: "Code", summary: "Write a script to automate a task",
    milestones: ["Working script", "Tests and usage notes"],
    spec: "Write a script for the task I describe in the attachments. Keep dependencies minimal and list them. Do not call external services unless the brief allows it.",
    acceptance: "A script that runs on the sample input I provide, with a short README and a passing test run.",
    verifierRef: "Run the script on the sample input and compare the output with the expected result." },
  { key: "review", category: "code", title: "Review a pull request", label: "Code", summary: "Review a pull request",
    milestones: ["Findings list", "Suggested fixes"],
    spec: "Review the pull request I link. Look for correctness bugs, security issues and missing tests. Rank the findings by severity and do not rewrite code that is not part of the change.",
    acceptance: "A ranked list of findings with file and line references, and a suggested fix for every high-severity item.",
    verifierRef: "Spot-check three findings against the diff." },
  { key: "security", category: "code", title: "Review a contract for security", label: "Security", summary: "Security review of a smart contract",
    milestones: ["Scope and threat model", "Findings report"],
    spec: `Review a smart contract for security problems.

Scope (fill in before posting): the repository and exact commit, or the deployed address with verified source. List the files in scope and anything left out.

Look for: broken access control, reentrancy, accounting and rounding errors, price manipulation, signature replay, denial of service, and what an owner or upgrade key can do.

For each finding give: severity (critical, high, medium or low), file and line, impact, steps to reproduce and a suggested fix.

Rules: test only on a local chain or a fork. Never send a transaction to a deployed contract. Say what you did not review. This is a review, not an audit.`,
    acceptance: "A scope and threat-model note, then a findings report ranked by severity. Every critical and high finding has a failing test or exact reproduction steps. The report lists what was checked and what was not, even when nothing was found.",
    verifierRef: "Run the reproduction for each critical and high finding against the named commit or a fork." },
  { key: "summary", category: "content", title: "Summarize a document", label: "Content", summary: "Summarize a long document",
    milestones: ["Outline", "Final summary"],
    spec: "Summarize the document I attach for a reader who has not seen it. Keep every number and date exactly as written and flag anything unclear instead of guessing.",
    acceptance: "A one-page summary and a list of the key figures with the page where each appears.",
    verifierRef: "Check the key figures against the source." },
] as const;

export function starterCards(): HTMLElement {
  return h("div.starters", templates.map((item, i) =>
    h("a.starter", { href: `#/post?template=${item.key}` },
      h("img", { src:`/assets/${["brief","agent","pay"][i % 3]}-px.svg?v=20261226-1514`, alt:"", width:380, height:160 }),
      h("span", h("small", item.label), h("strong", item.title)), icon("arrow"))));
}

export function openTemplates(): void {
  const cards = starterCards();
  const picker = modal({ title:"Choose a template", eyebrow:"New task", wide:true,
    body:[h("p", "Edit the example brief and set your own prices. Nothing is posted until you choose Seal & post task."), cards] });
  cards.addEventListener("click", () => picker.close());
}
