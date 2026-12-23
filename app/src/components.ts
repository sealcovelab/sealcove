import { verifyKeyBinding, type Hex, type PublicTask } from "@sealcove/core";
import { getAddress } from "viem";
import { h } from "./dom.ts";
import { icon } from "./icons.ts";
import { CATEGORY_LABEL, fingerprint, hoursText, shortAddr, usdgText } from "./format.ts";
import { actionBtn, emptyState, inlineError, liveCountdown, liveRel, pill, toast } from "./ui.ts";
import { signIn } from "./wallet.ts";
import { arbiterKeysRegisteredHere, registerArbiterKeys } from "./flows.ts";
import { keysReady, keysRegistered } from "./arbiter-model.ts";
import { cfg, sameAddr, state } from "./state.ts";
import { teamBadge } from "./team.ts";

/** Deterministic pearl-orb avatar for an address (no external identicon service). */
export function avatar(addr: string, size = 22): HTMLElement {
  const n = parseInt(addr.slice(2, 10), 16) || 0;
  const x = 25 + ((n >>> 4) % 40);
  const y = 20 + ((n >>> 12) % 40);
  return h("span.avatar", {
    "aria-hidden": "true",
    style: {
      width: `${size}px`,
      height: `${size}px`,
      background: `radial-gradient(circle at ${x}% ${y}%, #ededed 0%, #888 38%, #242424 100%)`,
    },
  });
}

export function taskCard(t: PublicTask, opts: { badge?: string } = {}): HTMLElement {
  const mine = sameAddr(t.requester, state.session);
  const running = !!t.deadlineAt && (t.state === "locking" || t.state === "working");
  const ms = t.milestones.length;
  return h(
    "div.panel.task-card.linked",
    h("div.card-top", h("span.cat-tag", CATEGORY_LABEL[t.category] ?? t.category), opts.badge ? h("span.badge", opts.badge) : null, t.teamTest ? teamBadge() : null, pill(t.state)),
    h("h3.card-summary", h("a.card-link", { href: `#/task/${t.id}` }, t.summary)),
    h("div.card-bounty", h("span.amount", usdgText(t.bountyUsdg)), h("span.unit", "USDG"), h("span.card-bounty-note", "bounty")),
    h(
      "dl.card-specs",
      h("div", h("dt", icon("lock"), "Milestones"), h("dd", `${ms} milestone${ms === 1 ? "" : "s"}`)),
      h("div", h("dt", icon("user"), "Requests"), h("dd", String(t.requests))),
      h("div", h("dt", icon("clock"), running ? "Deadline" : "Window"), h("dd", running ? liveCountdown(t.deadlineAt!) : hoursText(t.deadlineHours))),
    ),
    h(
      "div.card-foot",
      avatar(t.requester, 18),
      h("code", shortAddr(t.requester)),
      mine ? h("span.you", "you") : null,
      h("span.card-when", "posted ", liveRel(t.createdAt)),
      h("a.card-proof", { href: `#/proof/${t.id}`, title: "Public proof page for this task" }, icon("shield"), "proof"),
      h("span.card-go", icon("arrow")),
    ),
  );
}

export function signInGate(title: string, body: string): HTMLElement {
  return emptyState({
    icon: "wallet",
    title,
    body,
    action: actionBtn("Connect wallet", () => signIn(), { variant: "primary", icon: "wallet", pending: "Connecting…" }),
  });
}

export function pageHead(eyebrow: string, title: (string | Node)[], lede?: string, aside?: Node): HTMLElement {
  return h("header.page-head", h("div.page-head-copy", h("div.eyebrow", eyebrow), h("h1.display", ...title), lede ? h("p.lede", lede) : null), aside ?? null);
}

export function bigStat(label: string, value: string, unit?: string): HTMLElement {
  return h("div.big-stat", h("div.big-stat-label", label), h("div.big-stat-value", value, unit ? h("small", unit) : null));
}

/** Comparable fingerprints of a counterparty's public sealing keys (X25519 and, when present, X-Wing). */
export function keyFingerprints(x25519: string | null | undefined, xwing?: string | null): HTMLElement {
  return h(
    "span.fingerprints",
    x25519 ? h("span.fp", h("small.muted", "X25519 "), h("code", fingerprint(x25519))) : h("span.warn-text", "no key"),
    xwing ? h("span.fp", h("small.muted", "X-Wing "), h("code", fingerprint(xwing))) : null,
  );
}

/** A note that shows a counterparty key's fingerprint together with an honest statement of where the key came from. */
export function keyNote(
  label: string,
  x25519: string | null | undefined,
  xwing: string | null | undefined,
  caveat: string,
  owner?: { address: string; sig: string | null | undefined },
): HTMLElement {
  // When the owner signed these keys, check that here, in the browser: the server's word is no longer all there is.
  const verdict = h("span", caveat);
  if (owner?.sig && x25519) {
    void verifyKeyBinding(getAddress(owner.address), x25519 as Hex, (xwing ?? null) as Hex | null, owner.sig as Hex).then((ok) => {
      verdict.textContent = ok
        ? "Signed by their wallet and checked in this browser, so the server cannot have swapped it."
        : "The wallet's signature does NOT match this key. Do not approve, deliver or seal anything to it.";
      verdict.classList.toggle("warn-text", !ok);
    });
  }
  return h("p.note.key-note", icon("key"), h("span", h("b", `${label}: `), keyFingerprints(x25519, xwing), " ", verdict));
}

/** Shown while the arbiter has not registered sealing keys: without them nobody can open a dispute. */
export function noArbiterKeyNote(): HTMLElement | null {
  if (cfg().arbiterKey) return null;
  return h(
    "div.note.note-warn.dispute-warning",
    { role: "note" },
    icon("alert"),
    h(
      "span",
      h("b", "Disputes are not available yet: the arbiter has not registered its sealing keys."),
      " Until they do, a requester cannot put a delivery before the arbiter: the only options are to release, or let the review window end so the agent can claim.",
    ),
  );
}

/* ───────────── arbiter onboarding ───────────── */

function keysConfirmation(): HTMLElement {
  return h(
    "section.panel.nudge.nudge-ok",
    { role: "status" },
    h("span.nudge-icon", { "aria-hidden": "true" }, icon("check")),
    h(
      "div.nudge-body",
      h("h2.nudge-title", "Sealing keys registered"),
      h("p", "Requesters can now open disputes against this escrow. Keep this wallet safe: only it can open the evidence they seal to these keys."),
      h("a.dash-link", { href: "#/arbiter" }, "Open the arbiter console", icon("arrow")),
    ),
  );
}

/**
 * Shown to the arbiter wallet, and only to it, while its sealing keys are not registered: without them no requester can
 * open a dispute. One button runs the whole flow (the "Sign & unlock" dialog included) and the card turns into a confirmation.
 * Returns null for everyone else, and for the arbiter once the keys are registered (unless it just did so in this tab).
 */
export function arbiterKeysCard(): HTMLElement | null {
  const c = cfg();
  if (!sameAddr(state.session, c.arbiter)) return null;
  if (keysReady(c)) return arbiterKeysRegisteredHere() ? keysConfirmation() : null;
  const signOnly = keysRegistered(c); // registered before signatures existed: sign them, nothing else changes
  const err = inlineError();
  const card = h("section.panel.nudge.nudge-arbiter", { "aria-labelledby": "nudge-title" });
  const button = actionBtn(
    signOnly ? "Sign sealing keys" : "Register sealing keys",
    async () => {
      await registerArbiterKeys();
      toast(signOnly ? "Sealing keys signed. Requesters can open disputes again." : "Sealing keys registered. Requesters can now open disputes.", "ok");
      if (!card.isConnected) return;
      const done = keysConfirmation();
      card.replaceWith(done);
      done.tabIndex = -1;
      done.focus();
    },
    { variant: "primary", size: "lg", icon: "key", pending: "Signing…", errorTarget: err },
  );
  card.append(
    h("span.nudge-icon", { "aria-hidden": "true" }, icon("key")),
    h(
      "div.nudge-body",
      h("h2.nudge-title", { id: "nudge-title" }, signOnly ? "Sign your sealing keys so requesters can open disputes" : "Register your sealing keys so requesters can open disputes"),
      h(
        "p",
        signOnly
          ? "You are the arbiter of this escrow and your sealing keys are registered, but not signed by this wallet. SeaLCove clients now refuse unsigned keys, so until you sign them a requester cannot put a delivery before you."
          : "You are the arbiter of this escrow, but your sealing keys are not registered yet. Until they are, a requester cannot put a delivery before you, and every dispute is impossible.",
      ),
      h(
        "ol.nudge-steps",
        h("li", h("b", "Register."), " Press the button."),
        h("li", h("b", "Sign & unlock."), " Your wallet asks for one free message signature (no transaction, no gas). Your sealing keys are derived from it in this tab, and only their public halves are sent to the server."),
      ),
      h("div.nudge-actions", button),
      err,
    ),
  );
  return card;
}
