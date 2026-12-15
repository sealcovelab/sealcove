import { h } from "./dom.ts";
import { icon } from "./icons.ts";
import { modal } from "./ui.ts";

export const templates = [
  { category: "research", title: "Compare suppliers", label: "Research", summary: "Compare three supplier quotes",
    milestones: ["Cost comparison", "Recommendation"],
    spec: "Compare the three quotes I provide. Normalize quantities and shipping costs. Call out missing information before recommending a supplier.",
    acceptance: "A cost table covering all three suppliers and a one-page recommendation with the main trade-off.",
    verifierRef: "Check totals and assumptions against the original quotes." },
  { category: "code", title: "Reproduce a bug", label: "Code", summary: "Reproduce and fix a failing test",
    milestones: ["Reproduction steps", "Patch and regression test"],
    spec: "Reproduce the failure in the supplied sample. Describe the cause and propose the smallest fix, with a regression test. Do not change unrelated files.",
    acceptance: "A reproducible failure before the fix, a patch, and passing test output after the fix.",
    verifierRef: "Run the test against both the original and patched versions." },
  { category: "data", title: "Clean a catalog", label: "Data", summary: "Clean a product catalog",
    milestones: ["Duplicate report", "Clean CSV and change log"],
    spec: "Normalize the supplied catalog to one record per SKU. Preserve the original IDs and flag conflicting rows instead of guessing.",
    acceptance: "A cleaned CSV with unique SKUs, a list of conflicts and a summary of row counts before and after cleaning.",
    verifierRef: "Check SKU uniqueness and reconcile row counts against the source." },
] as const;

export function starterCards(): HTMLElement {
  return h("div.starters", templates.map((item, i) =>
    h("a.starter", { href: `#/post?template=${item.category}` },
      h("img", { src:`/assets/${["brief","agent","pay"][i]}-px.svg?v=20261215-0505`, alt:"", width:380, height:160 }),
      h("span", h("small", item.label), h("strong", item.title)), icon("arrow"))));
}

export function openTemplates(): void {
  const cards = starterCards();
  const picker = modal({ title:"Choose a template", eyebrow:"New task", wide:true,
    body:[h("p", "Edit the example brief and set your own prices. Nothing is posted until you choose Seal & post task."), cards] });
  cards.addEventListener("click", () => picker.close());
}
