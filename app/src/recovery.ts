/**
 * The optional recovery code: 32 random bytes mixed into the sealing keys, so the wallet signature alone no longer
 * derives them. Kept in this browser; the owner keeps a copy, because nobody else has one.
 */
import { formatRecoveryCode, newSealingSecret, parseRecoveryCode } from "@sealcove/core";
import { h, replace } from "./dom.ts";
import { icon } from "./icons.ts";
import { downloadBytes } from "./flows.ts";
import { copyBtn, inlineError, modal, showError, toast } from "./ui.ts";

const slot = (address: string): string => `sealcove.recovery.${address.toLowerCase()}`;

export const hasRecoveryCode = (address: string): boolean => localStorage.getItem(slot(address)) !== null;

export function recoverySecret(address: string): Uint8Array | undefined {
  const code = localStorage.getItem(slot(address));
  return code === null ? undefined : parseRecoveryCode(code);
}

/** Creates, enters, shows or removes the code for `address`; `changed` runs when the sealing keys must be derived again. */
export function recoveryDialog(address: string, changed: () => void): void {
  const body = h("div.recovery");
  const m = modal({ title: "Recovery code", eyebrow: "Sealing key", icon: "key", body });

  const save = (code: string, done: string) => {
    localStorage.setItem(slot(address), code);
    changed();
    m.close();
    toast(done, "ok");
  };
  const codeView = (code: string): HTMLElement =>
    h(
      "div.recovery-code",
      h("code", code),
      copyBtn(code, "Copy recovery code"),
      h(
        "button.btn.btn-subtle.btn-sm",
        {
          type: "button",
          onclick: () => downloadBytes(`sealcove-recovery-${address.slice(0, 8)}.txt`, new TextEncoder().encode(`${code}\nWallet: ${address}\nKeep this private. Without it, briefs sealed to this key cannot be opened.\n`)),
        },
        icon("download"),
        "Download",
      ),
    );
  /** A field that turns the code on once it holds a valid one (and, after creating, the same one). */
  const entry = (label: string, cta: string, expected: string | null): HTMLElement => {
    const input = h<HTMLInputElement>("input", { type: "text", autocomplete: "off", spellcheck: false, "aria-label": label, placeholder: "seal-…" });
    const err = inlineError();
    return h(
      "form.recovery-entry",
      {
        novalidate: true,
        onsubmit: (e: Event) => {
          e.preventDefault();
          try {
            const code = formatRecoveryCode(parseRecoveryCode(input.value));
            if (expected !== null && code !== expected) return showError(err, "That is not the code shown above.");
            save(code, "Recovery code is on in this browser. Unlock your sealing key again.");
          } catch (x) {
            showError(err, x instanceof Error ? x.message : String(x));
          }
        },
      },
      h("div.field", h("label", label), input),
      h("button.btn.btn-primary.btn-sm", { type: "submit" }, cta),
      err,
    );
  };

  const current = localStorage.getItem(slot(address));
  if (current !== null) {
    const shown = h("div");
    replace(
      body,
      h("p", "On in this browser. New tasks and requests are sealed to a key that needs both your wallet and this code."),
      h("button.btn.btn-ghost.btn-sm", { type: "button", onclick: () => replace(shown, codeView(current)) }, "Show the code"),
      shown,
      h("p.help.help-warn", icon("alert"), "Turning it off here forgets the code in this browser. Anything sealed while it was on stays unreadable without it."),
      h(
        "button.btn.btn-danger.btn-sm",
        {
          type: "button",
          onclick: () => {
            localStorage.removeItem(slot(address));
            changed();
            m.close();
            toast("Recovery code removed from this browser", "info");
          },
        },
        "Turn off in this browser",
      ),
    );
    return;
  }

  const create = () => {
    const code = formatRecoveryCode(newSealingSecret());
    replace(
      body,
      h("p", h("b", "Save this code now."), " SeaLCove never sees it and cannot recover it."),
      codeView(code),
      entry("Paste the code back to turn it on", "Turn on", code),
    );
  };
  replace(
    body,
    h("p", "Your sealing keys come from one wallet signature: anyone who gets that signature can open what is sealed to you. A recovery code adds 32 random bytes that only you hold."),
    h(
      "ul.bullets",
      h("li", "Without the code, a new browser or a cleared one cannot open anything sealed while it was on. There is no reset."),
      h("li", "Older briefs stay readable."),
      h("li", "Wallets you already work with will see your key changed, and their app will refuse it until they confirm with you."),
    ),
    h("button.btn.btn-primary.btn-sm", { type: "button", onclick: create }, "Create a code"),
    h("details", h("summary", "I already have a code"), entry("Your recovery code", "Use this code", null)),
  );
}
