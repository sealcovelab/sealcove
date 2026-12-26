import { quickJump } from "./jump.ts";
import { NAV_GROUPS, VOTE_ITEM, navGroupsFor, navItem, type NavItem } from "./nav.ts";
import { addressUrl, CHAIN_ID, formatUsdg } from "@sealcove/core";
import { h, replace } from "./dom.ts";
import { icon } from "./icons.ts";
import { api, expireSession } from "./api.ts";
import { cfg, isDevRpc, sameAddr, setState, state, subscribe } from "./state.ts";
import { hasRecoveryCode, recoveryDialog } from "./recovery.ts";
import { telegramDialog } from "./telegram.ts";
import { ensureChain, refreshBalance, restoreWallet, sealingKeys, signIn, signOut, startDiscovery } from "./wallet.ts";
import { actionBtn, confirmDialog, copyBtn, emptyState, errorMessage, errorState, modal, poll, startTicker, toast } from "./ui.ts";
import { avatar } from "./components.ts";
import { fingerprint, shortAddr, usdgText } from "./format.ts";
import { clearPins, configWarnings, loadPins } from "./pins.ts";
import { clearKeyPins, countKeyPins } from "./key-pins.ts";
import { currentPath, go, mountRouter, type Route } from "./router.ts";
import { boardView } from "./views/board.ts";
import { dashboardView } from "./views/home.ts";
import { postView } from "./views/post.ts";
import { taskView } from "./views/task.ts";
import { mineView, workView } from "./views/lists.ts";
import { agentsView, agentView } from "./views/agents.ts";
import { statsView } from "./views/stats.ts";
import { arbiterView } from "./views/arbiter.ts";
import { finishedView } from "./views/finished.ts";
import { reputationAgentView, reputationView } from "./views/reputation.ts";
import { proofView } from "./views/proof.ts";
import { voteView } from "./views/vote.ts";
import { webhookView } from "./views/webhook.ts";
import { scanView } from "./views/scan.ts";
import { refreshHolder, tokenOn } from "./holder.ts";

const ROUTES: Route[] = [
  { re: /^\/(?:home|dashboard)$/, view: dashboardView, nav: "home", title: "Dashboard" },
  { re: /^\/board$/, view: boardView, nav: "board", title: "Open work" },
  { re: /^\/post$/, view: postView, nav: "post", title: "Post a sealed task" },
  { re: /^\/task\/([0-9a-fA-F]{16})$/, view: taskView, nav: "", title: "Task" },
  { re: /^\/mine$/, view: mineView, nav: "mine", title: "My tasks" },
  { re: /^\/work$/, view: workView, nav: "work", title: "My work" },
  { re: /^\/finished$/, view: finishedView, nav: "finished", title: "Finished tasks" },
  { re: /^\/agents$/, view: agentsView, nav: "agents", title: "Agents" },
  { re: /^\/agent\/(0x[0-9a-fA-F]{40})$/, view: agentView, nav: "agents", title: "Agent" },
  { re: /^\/reputation$/, view: reputationView, nav: "reputation", title: "Reputation" },
  { re: /^\/reputation\/(\d{1,78})$/, view: reputationAgentView, nav: "reputation", title: "Agent reputation" },
  { re: /^\/stats$/, view: statsView, nav: "stats", title: "Stats" },
  { re: /^\/arbiter$/, view: arbiterView, nav: "arbiter", title: "Arbiter" },
  { re: /^\/scan$/, view: scanView, nav: "scan", title: "Contract scan" },
  { re: /^\/vote$/, view: voteView, nav: "vote", title: "Weekly vote" },
  { re: /^\/webhook$/, view: webhookView, nav: "webhook", title: "Webhook" },
  { re: /^\/proof\/([0-9a-fA-F]{16})$/, view: proofView, nav: "", title: "Public proof" },
];

/** One link of the rail / phone bar. Resources are pages of the site, not of the app. */
function navLinkFor(item: NavItem): HTMLAnchorElement {
  if (item.resource) return h<HTMLAnchorElement>("a.nav-link.reference", { href: item.href, "data-nav": item.key }, icon(item.icon), h("span.nav-caption", item.label));
  return h<HTMLAnchorElement>(
    `a.nav-link${item.key === "post" ? ".nav-post" : ""}`,
    { href: item.href, "data-nav": item.key, "data-primary": item.primary ? "" : null },
    icon(item.icon),
    h("span.nav-caption", item.label),
  );
}

/** "More" on phones: the pages the bottom bar has no room for, grouped as in the rail. */
function openAllPages(): void {
  if (document.querySelector("dialog[open]")) return;
  const dialog = modal({
    title: "All pages",
    body: navGroupsFor(tokenOn()).map((g) =>
      h(
        "section.more-group",
        g.title ? h("h3.more-title", g.title) : null,
        h("ul.more-list", g.items.map((i) => h("li", h("a", { href: i.href, "aria-current": currentPath() === i.href.replace(/^#/, "") ? "page" : null, onclick: () => dialog.close() }, icon(i.icon), i.label, icon("arrow"))))),
      ),
    ),
  });
}

export async function boot(): Promise<void> {
  startDiscovery();
  startTicker();
  const navLinks = NAV_GROUPS.flatMap((g) => g.items).filter((i) => !i.resource).map(navLinkFor);
  const more = h<HTMLButtonElement>("button.nav-link.nav-more", { type: "button", "aria-haspopup": "dialog", onclick: openAllPages }, icon("dots"), h("span.nav-caption", "More"));
  const chainSlot = h("div.chain-slot");
  const holderSlot = h("span.holder-slot");
  const walletSlot = h("div.wallet-slot");
  const banner = h("div.banner-slot");
  const outlet = h("main.container.outlet", { id: "main", tabindex: -1 }, h("p.app-loading", {role:"status"}, "Loading workspace…"));
  const footerSlot = h("footer.footer");
  document.body.append(
    h("a.skip", { href: "#main", onclick: (e: Event) => { e.preventDefault(); outlet.focus(); } }, "Skip to content"),
    h(
      "header.topbar",
      h(
        "div.container.topbar-inner",
        h(
          "a.brand",
          { href: "/", "aria-label": "SeaLCove home" },
          h("img", { src: "/assets/logo.svg?v=20261226-1514", alt: "", width: 32, height: 32, onerror: (e: Event) => ((e.target as HTMLElement).hidden = true) }),
          h("span.wordmark", "SeaLCove"),
        ),
        h("nav.nav", { "aria-label": "Main" },
          NAV_GROUPS.map((g) => [
            g.title ? h("span.rail-title", g.title) : null,
            g.items.map((i) => (i.resource ? navLinkFor(i) : navLinks.find((a) => a.dataset.nav === i.key)!)),
          ]),
          more,
        ),
        h("div.workspace-name", "SeaLCove", h("span", "/"), h("b.active-name", "Workspace")),
        h("div.top-right", quickJump(), holderSlot, chainSlot, walletSlot),
      ),
    ),
    banner,
    outlet,
    footerSlot,
  );
  outlet.tabIndex = -1;

  const sessionRequest = api.session().catch(() => ({address:null}));
  try {
    setState({ config: await api.config() });
  } catch (e) {
    replace(outlet, errorState(e, () => location.reload()));
    return;
  }

  const [session] = await Promise.all([sessionRequest, restoreWallet()]);
  setState({ session: session.address });
  void refreshBalance();

  // The Vote page joins the rail only when the deployment announced a token.
  if (tokenOn()) {
    const vote = navLinkFor(VOTE_ITEM);
    navLinks.find((a) => a.dataset.nav === "stats")?.after(vote);
    navLinks.push(vote);
  }
  const renderChrome = () => {
    renderHolder(holderSlot);
    renderChain(chainSlot);
    renderWallet(walletSlot);
    renderBanner(banner);
  };
  renderChrome();
  renderFooter(footerSlot);
  subscribe(renderChrome);
  void refreshHolder();
  subscribe((changed) => {
    if (changed.includes("session")) void refreshHolder();
  });

  const render = mountRouter(
    ROUTES,
    outlet,
    (nav) => {
      document.querySelector(".active-name")!.textContent = navItem(nav)?.label ?? "Task";
      navLinks.forEach((a) => {
        const on = a.dataset.nav === nav;
        a.classList.toggle("active", on);
        if (on) a.setAttribute("aria-current", "page");
        else a.removeAttribute("aria-current");
      });
      // On a phone only the primary pages have a tab: "More" stands for the current page when it has none.
      const hidden = navLinks.some((a) => a.dataset.nav === nav && a.dataset.primary === undefined);
      more.classList.toggle("active", hidden);
      if (hidden) more.setAttribute("aria-current", "page");
      else more.removeAttribute("aria-current");
    },
    () => emptyState({ icon: "search", title: "Nothing here", body: "That page does not exist.", action: h("a.btn.btn-primary", { href: "#/board" }, "Browse open work") }),
  );
  // Everyone lands on the dashboard; the board is one click away.
  if (!location.hash || location.hash === "#" || location.hash === "#/") history.replaceState(null, "", "#/home");
  render();
  // The 7-day session cookie can lapse while a tab stays open; notice it instead of failing silently.
  poll(new AbortController().signal, checkSession, 60_000);
  // A balance the server reads is cached for minutes; ask again about as often so the badge follows a sale or a purchase.
  poll(new AbortController().signal, refreshHolder, 300_000);
}

async function checkSession(): Promise<void> {
  if (!state.session) return;
  const { address } = await api.session();
  if (!sameAddr(address, state.session)) expireSession();
}

/** The small "Holder" badge next to the wallet: only for a signed-in wallet the server counts as a holder. */
function renderHolder(slot: HTMLElement): void {
  const t = state.config?.token;
  replace(
    slot,
    t && state.session && state.holder
      ? h("a.badge.badge-holder", { href: "#/vote", title: `This wallet holds at least ${t.holderMin.toLocaleString("en-US")} ${t.symbol}: it sees new tasks first, has higher rate limits and can vote.` }, icon("star"), "Holder")
      : null,
  );
}

function renderChain(slot: HTMLElement): void {
  const c = cfg();
  const wrong = state.account && state.walletChainId !== null && state.walletChainId !== c.chainId;
  if (wrong) {
    replace(slot, actionBtn("Wrong network", () => ensureChain(), { variant: "danger", size: "sm", icon: "alert", pending: "Switching…", title: `Switch your wallet to chain ${c.chainId}` }));
    return;
  }
  const dev = isDevRpc();
  replace(
    slot,
    h(
      `span.chain-badge${dev ? ".dev" : ""}`,
      { title: `${dev ? "Local dev chain" : "Robinhood Chain"} · eip155:${c.chainId}` },
      h("i.dot", { "aria-hidden": "true" }),
      h("span.chain-name", dev ? "Dev chain" : c.chainId === CHAIN_ID ? "Robinhood Chain" : `Chain ${c.chainId}`),
    ),
  );
}

let menuOpen = false;
/** Where focus goes after the next render of the wallet widget: a menu item index, or the trigger. */
let pendingFocus: number | "trigger" | null = null;

const menuItems = (slot: HTMLElement): HTMLElement[] => Array.from(slot.querySelectorAll<HTMLElement>('[role="menuitem"]'));

function renderWallet(slot: HTMLElement): void {
  const s = state.session;
  // The widget is rebuilt on every state change (balance, keys); remember what had focus so it is not lost.
  const active = document.activeElement as HTMLElement | null;
  let restore: number | "trigger" | null = null;
  if (active && slot.contains(active)) {
    const idx = menuItems(slot).indexOf(active);
    restore = idx >= 0 ? idx : active.classList.contains("wallet-btn") ? "trigger" : null;
  }
  const settle = (btn: HTMLElement | null) => {
    const want = pendingFocus ?? restore;
    pendingFocus = null;
    if (want === "trigger") btn?.focus();
    else if (typeof want === "number") {
      const items = menuItems(slot);
      (want < 0 ? items[items.length - 1] : items[want])?.focus();
    }
  };
  if (!s) {
    menuOpen = false;
    replace(slot, actionBtn("Connect wallet", async () => {
      await signIn();
      // Signing in from the board lands on the dashboard; anywhere else stays put.
      if (currentPath() === "/board") go("/home");
    }, { variant: "primary", size: "sm", icon: "wallet", pending: "Connecting…" }));
    return;
  }
  const c = cfg();
  const mismatch = !!state.account && !sameAddr(state.account, s);
  const btn = h(
    "button.wallet-btn",
    {
      type: "button",
      "aria-haspopup": "menu",
      "aria-expanded": String(menuOpen),
      "aria-controls": "wallet-menu",
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        menuOpen = !menuOpen;
        // Opened from the keyboard (Enter/Space report no pointer click): move into the menu.
        pendingFocus = menuOpen ? (e.detail === 0 ? 0 : "trigger") : "trigger";
        renderWallet(slot);
      },
      onkeydown: (e: KeyboardEvent) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        menuOpen = true;
        pendingFocus = e.key === "ArrowDown" ? 0 : -1;
        renderWallet(slot);
      },
    },
    avatar(s),
    h("span.wallet-addr", shortAddr(s)),
    h("span.wallet-bal", state.balance === null ? "— USDG" : `${usdgText(formatUsdg(state.balance))} USDG`),
    mismatch ? h("span.wallet-warn", { title: "Your wallet is on a different account" }, icon("alert")) : null,
  );
  const sealed = state.sealing && sameAddr(state.sealing.address, s);
  const pins = loadPins();
  const item = (el: HTMLElement): HTMLElement => {
    el.setAttribute("role", "menuitem");
    el.tabIndex = -1;
    return el;
  };
  const menu = menuOpen
    ? h(
        "div.menu.panel",
        {
          id: "wallet-menu",
          role: "menu",
          "aria-label": "Wallet",
          onclick: (e: Event) => e.stopPropagation(),
          onkeydown: (e: KeyboardEvent) => {
            const items = menuItems(slot);
            const at = items.indexOf(document.activeElement as HTMLElement);
            if (e.key === "ArrowDown") items[(at + 1) % items.length]?.focus();
            else if (e.key === "ArrowUp") items[(at - 1 + items.length) % items.length]?.focus();
            else if (e.key === "Home") items[0]?.focus();
            else if (e.key === "End") items[items.length - 1]?.focus();
            else if (e.key === "Tab") {
              menuOpen = false;
              renderWallet(slot);
              return;
            } else return;
            e.preventDefault();
          },
        },
        h("div.menu-head", { role: "none" }, avatar(s, 34), h("div", h("div.menu-label", "Signed in"), h("div.hash", h("code", shortAddr(s)), item(copyBtn(s, "Copy address"))))),
        mismatch ? h("p.note.note-warn", { role: "none" }, `Wallet is on ${shortAddr(state.account)}. Switch back, or sign out and sign in with that account.`) : null,
        h("div.menu-row", { role: "none" }, h("span", "USDG balance"), h("b.mono", state.balance === null ? "—" : usdgText(formatUsdg(state.balance)))),
        h(
          "div.menu-row",
          { role: "none" },
          h("span", icon(sealed ? "unlock" : "lock"), sealed ? "Sealing key unlocked" : "Sealing key locked"),
          sealed
            ? item(h("button.link-btn", { type: "button", onclick: () => setState({ sealing: null }) }, "Forget"))
            : item(h("button.link-btn", { type: "button", onclick: () => sealingKeys().catch((e) => toast(errorMessage(e), "err")) }, "Unlock")),
        ),
        sealed && state.sealing
          ? h("div.menu-row", { role: "none", title: "Counterparties can compare this with the key the server shows them for you" }, h("span", icon("key"), "Key fingerprint"), h("code.fp-code", fingerprint(state.sealing.key.x25519.pub)))
          : null,
        h(
          "div.menu-row",
          { role: "none", title: "An extra secret for your sealing key, so the wallet signature alone cannot open your briefs" },
          h("span", icon("key"), hasRecoveryCode(s) ? "Recovery code on" : "Recovery code off"),
          item(
            h(
              "button.link-btn",
              {
                type: "button",
                onclick: () => {
                  closeMenu(slot);
                  recoveryDialog(s, () => {
                    setState({ sealing: null });
                    renderWallet(slot);
                  });
                },
              },
              hasRecoveryCode(s) ? "Manage" : "Set up",
            ),
          ),
        ),
        c.telegram
          ? h(
              "div.menu-row",
              { role: "none", title: "Get a Telegram message when a task needs you. Telegram learns which wallet the chat belongs to." },
              h("span", icon("link"), "Telegram alerts"),
              item(h("button.link-btn", { type: "button", onclick: () => { closeMenu(slot); telegramDialog(); } }, "Manage")),
            )
          : null,
        pins ? h("div.menu-row", { role: "none" }, h("span", icon("shield"), "Escrow pinned"), item(h("button.link-btn", { type: "button", onclick: () => void forgetPins(slot) }, "Clear pin"))) : null,
        countKeyPins() > 0
          ? h("div.menu-row", { role: "none", title: "Keys this browser accepted for counterparties; a different key later is refused" }, h("span", icon("key"), `${countKeyPins()} counterparty key${countKeyPins() === 1 ? "" : "s"} pinned`), item(h("button.link-btn", { type: "button", onclick: () => void forgetKeyPins(slot) }, "Reset pinned keys")))
          : null,
        item(h("a.menu-item", { href: `#/agent/${s}`, onclick: () => closeMenu(slot) }, icon("user"), "My agent record")),
        item(h("a.menu-item", { href: addressUrl(s, c.explorerUrl), target: "_blank", rel: "noopener noreferrer" }, icon("external"), "View on explorer")),
        item(h("button.menu-item", { type: "button", onclick: () => { closeMenu(slot); void signOut(); } }, icon("logout"), "Sign out")),
      )
    : null;
  replace(slot, h("div.wallet-wrap", btn, menu));
  settle(btn);
}

function closeMenu(slot: HTMLElement, refocus = false): void {
  menuOpen = false;
  if (refocus) pendingFocus = "trigger";
  renderWallet(slot);
}

async function forgetPins(slot: HTMLElement): Promise<void> {
  const ok = await confirmDialog({
    title: "Clear the pinned escrow?",
    body: h("p", "Your next lock will show the server's escrow and USDG addresses again and ask you to pin them. Only do this if you deliberately moved to a new deployment."),
    cta: "Clear pin",
    danger: true,
    icon: "shield",
  });
  if (!ok) return;
  clearPins();
  toast("Escrow pin cleared", "info");
  renderWallet(slot);
}

async function forgetKeyPins(slot: HTMLElement): Promise<void> {
  const ok = await confirmDialog({
    title: "Reset the pinned counterparty keys?",
    body: h("p", "This browser remembers the sealing key of each wallet it sealed to. A key that later differs is refused: that is either an old signed key being replayed or a wallet that really changed keys. Reset only after the owner confirmed it changed keys; the next key each wallet presents is pinned afresh."),
    cta: "Reset pinned keys",
    danger: true,
    icon: "key",
  });
  if (!ok) return;
  clearKeyPins();
  toast("Pinned keys reset", "info");
  renderWallet(slot);
}

document.addEventListener("click", () => {
  if (!menuOpen) return;
  const slot = document.querySelector<HTMLElement>(".wallet-slot");
  if (slot) closeMenu(slot);
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !menuOpen || document.querySelector("dialog[open]")) return;
  const slot = document.querySelector<HTMLElement>(".wallet-slot");
  if (slot) closeMenu(slot, true);
});

function renderBanner(slot: HTMLElement): void {
  const warnings = configWarnings();
  const items: HTMLElement[] = [];
  if (warnings.length) {
    items.push(
      h(
        "div.banner.banner-bad",
        { role: "alert" },
        icon("alert"),
        h("div", h("b", "Server configuration does not match SeaLCove mainnet. Locking is disabled. "), warnings.join(" ")),
      ),
    );
  }
  if (state.sessionExpired) {
    items.push(
      h(
        "div.banner.banner-warn",
        { role: "alert" },
        icon("clock"),
        h("div", h("b", "Your session expired. "), "Sessions last 7 days. Sign in again to keep working; nothing was changed on chain."),
        actionBtn("Sign in again", () => signIn(), { size: "sm", variant: "primary", pending: "Signing in…" }),
      ),
    );
  }
  if (state.session && state.account && !sameAddr(state.session, state.account)) {
    items.push(
      h(
        "div.banner.banner-warn",
        icon("info"),
        h("div", `Your wallet switched to ${shortAddr(state.account)} while you are signed in as ${shortAddr(state.session)}. Signatures are disabled until they match.`),
        actionBtn("Sign in as this wallet", async () => { await signOut(); await signIn(); }, { size: "sm", variant: "ghost", pending: "Signing in…" }),
      ),
    );
  }
  replace(slot, items.length ? h("div.container.banners", items) : null);
}

function renderFooter(slot: HTMLElement): void {
  const c = cfg();
  replace(
    slot,
    h(
      "div.container.footer-inner",
      h(
        "div.footer-pilot",
        h("span.pilot-tag", icon("alert"), "Pilot"),
        h(
          "p",
          `Bounties are capped at ${usdgText(c.pilotCapUsdg)} USDG per task. The escrow contract is unaudited — only lock amounts you can afford to lose. Payments use USDG, not a project token.`,
        ),
      ),
      h(
        "div.footer-links",
        h("a", { href: "/" }, "Home"),
        h("a", { href: "/docs/" }, "Docs"),
        h("a", { href: "/.well-known/agent-registration.json" }, "Agent registration"),
        h("a", { href: addressUrl(c.escrow, c.explorerUrl), target: "_blank", rel: "noopener noreferrer" }, "Escrow ", h("code", shortAddr(c.escrow))),
      ),
    ),
  );
}
