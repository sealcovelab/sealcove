import type { TeamFilter } from "@sealcove/core";
import { h } from "./dom.ts";
import { icon } from "./icons.ts";
import { cfg, state } from "./state.ts";
import { modal } from "./ui.ts";
import { TEAM_EXPLAINER, TEAM_OPTIONS, hashWithTeam, parseTeamFilter, teamFromHash } from "./team-model.ts";

const KEY = "sealcove:team-filter";

/** Wallets the SeaLCove team runs to test the product, as published by `/api/config`. */
export const teamWallets = (): string[] => (state.config ? (cfg().teamTestWallets ?? []) : []);
export const teamEnabled = (): boolean => teamWallets().length > 0;

/**
 * The remembered activity filter: the `team` query of the page's hash wins, then this tab's session storage, then all
 * activity. Always "include" while no team wallets are configured.
 */
export function currentTeamFilter(): TeamFilter {
  if (!teamEnabled()) return "include";
  const fromHash = teamFromHash(location.hash);
  if (fromHash) return fromHash;
  try {
    return parseTeamFilter(sessionStorage.getItem(KEY)) ?? "include";
  } catch {
    return "include";
  }
}

/** Remembers the filter in this tab and shows it in the URL (a replace, so Back does not step through filter changes). */
export function rememberTeamFilter(filter: TeamFilter): void {
  try {
    sessionStorage.setItem(KEY, filter);
  } catch {
    /* storage unavailable: the URL still carries it */
  }
  const next = hashWithTeam(location.hash, filter);
  if (next !== location.hash) history.replaceState(null, "", next);
}

export function teamBadge(): HTMLElement {
  return h(
    "span.badge.badge-team",
    { title: "A real transaction between wallets run by the SeaLCove team to test the product." },
    "Team test",
  );
}

/** The wallet list behind "See the team's wallets": the same addresses `/api/config` publishes. */
export function showTeamWallets(): void {
  const m = modal({
    title: "Team test wallets",
    eyebrow: "Transparency",
    body: h(
      "div.team-wallets",
      h("p", TEAM_EXPLAINER),
      h("p.muted.small", "A task is a team test while its requester is one of these wallets and it has no worker yet or its worker is one too. If anyone else is approved on it, it is ordinary work. These wallets follow the same limits and settle the same way as everyone else."),
      h(
        "ul.team-wallet-list",
        teamWallets().map((w) => h("li", h("a", { href: `#/agent/${w}`, onclick: () => m.close() }, h("code", w)))),
      ),
      h("p.muted.small", "Also published as ", h("a", { href: "/api/config", target: "_blank", rel: "noopener noreferrer" }, h("code", "teamTestWallets")), " in /api/config."),
    ),
  });
  m.actions.append(h("button.btn.btn-primary", { type: "button", onclick: () => m.close() }, "Close"));
}

/**
 * "All activity · Without team tests · Team tests only" with the one-line explainer. Null while no team wallets are
 * configured: there is nothing to filter. `onChange` runs after the choice has been remembered.
 */
export function teamControl(current: TeamFilter, onChange: (filter: TeamFilter) => void): HTMLElement | null {
  if (!teamEnabled()) return null;
  const group = h("div.chips.team-seg", { role: "group", "aria-label": "Which activity to show" });
  const paint = (active: TeamFilter) => {
    group.replaceChildren(
      ...TEAM_OPTIONS.map((o) =>
        h(
          "button.chip",
          {
            type: "button",
            title: o.hint,
            "aria-pressed": String(active === o.key),
            onclick: () => {
              if (active === o.key) return;
              rememberTeamFilter(o.key);
              paint(o.key);
              onChange(o.key);
            },
          },
          o.label,
        ),
      ),
    );
  };
  paint(current);
  return h(
    "div.team-bar",
    group,
    h(
      "p.team-explainer.muted.small",
      icon("info"),
      h("span", TEAM_EXPLAINER, " ", h("button.link-btn.team-wallets-link", { type: "button", onclick: showTeamWallets }, `See the ${teamWallets().length} wallets`)),
    ),
  );
}
