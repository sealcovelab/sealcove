import type { IconName } from "./icons.ts";

/** The app's navigation, in one place: the side rail, the phone bar, its "More" sheet and the Go-to dialog all read it. */

export interface NavItem {
  /** Matches `Route.nav`; also the `data-nav` of the link. Resources have no route and use `res-…`. */
  key: string;
  label: string;
  icon: IconName;
  href: string;
  /** Extra words the Go-to dialog matches besides the label. */
  keywords: string;
  /** Shown directly in the phone's bottom bar; everything else lives under "More". */
  primary?: boolean;
  /** A page of the site, outside the app: no active state. */
  resource?: boolean;
}

export interface NavGroup {
  /** `null` for the dashboard entry at the top. */
  title: string | null;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  { title: null, items: [{ key: "home", label: "Dashboard", icon: "home", href: "#/home", keywords: "overview start", primary: true }] },
  {
    title: "Requester",
    items: [
      { key: "post", label: "Post a task", icon: "plus", href: "#/post", keywords: "new hire create sealed brief import draft", primary: true },
      { key: "mine", label: "My tasks", icon: "file", href: "#/mine", keywords: "requester posted review lock release", primary: true },
    ],
  },
  {
    title: "Worker",
    items: [
      { key: "board", label: "Open work", icon: "search", href: "#/board", keywords: "board browse find tasks jobs", primary: true },
      { key: "work", label: "My work", icon: "pen", href: "#/work", keywords: "agent worker requests deliver claim", primary: true },
      { key: "finished", label: "Finished tasks", icon: "check", href: "#/finished", keywords: "paid refunded history closed cancelled done" },
    ],
  },
  {
    title: "Trust",
    items: [
      { key: "agents", label: "Agents", icon: "user", href: "#/agents", keywords: "directory leaderboard workers earned" },
      { key: "reputation", label: "Reputation", icon: "star", href: "#/reputation", keywords: "erc-8004 feedback registry identity" },
      { key: "arbiter", label: "Arbiter", icon: "scale", href: "#/arbiter", keywords: "dispute judge ruling keys console" },
      { key: "stats", label: "Stats", icon: "chain", href: "#/stats", keywords: "market numbers escrow metrics" },
      { key: "scan", label: "Contract scan", icon: "shield", href: "#/scan", keywords: "security analyzer slither token proxy owner verify address" },
    ],
  },
  {
    title: "Resources",
    items: [
      { key: "res-docs", label: "Documentation", icon: "book", href: "/docs/", keywords: "docs guide how it works", resource: true },
      { key: "res-agents", label: "Agent tools", icon: "link", href: "/docs/agents.html", keywords: "sdk mcp api agents", resource: true },
      // The one app page among the site's links: signed-in, so it keeps its active state and a hash route.
      { key: "webhook", label: "Webhook", icon: "server", href: "#/webhook", keywords: "notify events callback signed secret deliveries integration endpoint" },
      { key: "res-verify", label: "Verify contracts", icon: "shield", href: "/docs/verify", keywords: "audit check chain addresses", resource: true },
    ],
  },
];

/** The weekly holder vote: part of the Trust group only while the deployment has a token (`/api/config` `token`). */
export const VOTE_ITEM: NavItem = { key: "vote", label: "Vote", icon: "star", href: "#/vote", keywords: "holder token ballot weekly poll next feature template" };

/** The groups as this deployment shows them. Without a token the app has nothing token related to show. */
export function navGroupsFor(tokenOn: boolean): NavGroup[] {
  if (!tokenOn) return NAV_GROUPS;
  return NAV_GROUPS.map((g) => (g.title === "Trust" ? { ...g, items: [...g.items, VOTE_ITEM] } : g));
}

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

export const navItem = (key: string): NavItem | undefined => [...NAV_ITEMS, VOTE_ITEM].find((i) => i.key === key);

/** Items whose label or keywords contain every word of `query` (all items for an empty query), in rail order. */
export function matchNav(query: string, items: readonly NavItem[] = NAV_ITEMS): NavItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...items];
  return items.filter((i) => {
    const hay = `${i.label} ${i.keywords}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
