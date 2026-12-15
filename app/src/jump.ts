import { h, replace } from "./dom.ts";
import { icon } from "./icons.ts";
import { tokenOn } from "./holder.ts";
import { matchNav, navGroupsFor } from "./nav.ts";
import { modal } from "./ui.ts";

/** Ctrl/⌘ K: a dialog that finds any page of the app or the docs by name or by what it is for. */
export function quickJump(): HTMLElement {
  const open = () => {
    if (document.querySelector("dialog[open]")) return;
    const input = h<HTMLInputElement>("input.jump-input", { type: "search", placeholder: "Find a page or guide", "aria-label": "Find a page or guide" });
    const results = h("div.jump-list");
    const dialog = modal({ title: "Go to", body: [input, results] });
    const groups = navGroupsFor(tokenOn());
    const items = groups.flatMap((g) => g.items);
    const groupOf = new Map(groups.flatMap((g) => g.items.map((i) => [i.key, g.title] as const)));
    const paint = () => {
      const matches = matchNav(input.value, items);
      replace(
        results,
        matches.length
          ? matches.map((i) => h("a", { href: i.href, onclick: dialog.close }, h("span.jump-label", i.label, groupOf.get(i.key) ? h("small.muted", ` · ${groupOf.get(i.key)}`) : null), icon("arrow")))
          : h("p.muted", "No matching pages."),
      );
    };
    input.oninput = paint;
    input.onkeydown = (e) => {
      const first = results.querySelector("a");
      if (e.key === "Enter") first?.click();
      if (e.key === "ArrowDown") {
        e.preventDefault();
        first?.focus();
      }
    };
    results.onkeydown = (e) => {
      const link = e.target as HTMLAnchorElement;
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const next = e.key === "ArrowUp" ? link.previousElementSibling : link.nextElementSibling;
        ((next as HTMLElement) ?? input).focus();
      }
    };
    paint();
    input.focus();
  };
  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && !e.repeat) {
      e.preventDefault();
      open();
    }
  });
  return h(
    "button.jump-btn",
    { type: "button", onclick: open, "aria-label": "Go to a page", "aria-keyshortcuts": "Control+k Meta+k" },
    icon("search"),
    h("span", "Go to"),
    h("kbd", /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K"),
  );
}
