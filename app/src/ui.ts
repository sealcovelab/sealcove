import { h, append, replace, type Child } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { ApiError } from "./api.ts";
import { countdown, relTime, shortAddr, shortHash, STATE_LABEL, MILESTONE_LABEL, fmtDate } from "./format.ts";
import type { MilestoneStatus, TaskState } from "@sealcove/core";

/** Thrown when the user closes a modal instead of continuing; callers swallow it silently. */
export class UserCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "UserCancelled";
  }
}

/** A problem with what the user typed or ticked: shown inline without turning the button into "Try again". */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

export function errorMessage(e: unknown): string {
  if (e instanceof UserCancelled) return "";
  if (e instanceof ApiError) return e.message;
  const any = e as { code?: number; name?: string; shortMessage?: string; message?: string; cause?: unknown } | null;
  const chain: typeof any[] = [];
  for (let cur = any, n = 0; cur && n < 6; cur = cur.cause as typeof any, n++) chain.push(cur);
  if (chain.some((c) => c?.code === 4001 || c?.name === "UserRejectedRequestError" || /user (rejected|denied)/i.test(c?.message ?? "")))
    return "Request rejected in your wallet.";
  if (any?.shortMessage) return any.shortMessage;
  if (any?.message) return any.message;
  return String(e);
}

/* ───────────── toasts ───────────── */

let toastHost: HTMLElement | null = null;
export function toast(message: string, kind: "ok" | "err" | "info" = "info", link?: { href: string; label: string }): void {
  if (!message) return;
  if (!toastHost) {
    toastHost = h("div.toasts", { role: "status", "aria-live": "polite" });
    document.body.append(toastHost);
  }
  const t = h(
    `div.toast.toast-${kind}`,
    icon(kind === "ok" ? "check" : kind === "err" ? "alert" : "info"),
    h("span.toast-msg", message),
    link ? h("a.toast-link", { href: link.href, target: "_blank", rel: "noopener noreferrer" }, link.label, icon("external")) : null,
    h("button.icon-btn.toast-x", { type: "button", "aria-label": "Dismiss", onclick: () => dismiss() }, icon("x")),
  );
  const dismiss = () => {
    t.classList.add("leaving");
    setTimeout(() => t.remove(), 220);
  };
  toastHost.append(t);
  setTimeout(dismiss, kind === "err" ? 9000 : 5000);
}

/* ───────────── modal ───────────── */

export interface ModalHandle {
  el: HTMLDialogElement;
  body: HTMLElement;
  actions: HTMLElement;
  close: () => void;
}

export function modal(opts: {
  title: string;
  eyebrow?: string;
  icon?: IconName;
  body: Child;
  wide?: boolean;
  onDismiss?: () => void;
  /** Asked before Esc, a backdrop click or × closes the dialog; return false to keep it open. */
  canDismiss?: () => boolean | Promise<boolean>;
}): ModalHandle {
  const body = h("div.modal-body");
  append(body, [opts.body]);
  const actions = h("div.modal-actions");
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    el.classList.add("leaving");
    setTimeout(() => {
      el.close();
      el.remove();
    }, 160);
  };
  const dismiss = async () => {
    if (closed) return;
    if (opts.canDismiss && !(await opts.canDismiss())) return;
    if (closed) return;
    close();
    opts.onDismiss?.();
  };
  const el = h<HTMLDialogElement>(
    `dialog.modal${opts.wide ? ".modal-wide" : ""}`,
    {
      "aria-label": opts.title,
      oncancel: (ev: Event) => {
        ev.preventDefault();
        void dismiss();
      },
      onclick: (ev: MouseEvent) => {
        if (ev.target === el) void dismiss();
      },
      // Chrome closes a dialog whose cancel event was prevented twice in a row; treat that as one more dismiss request.
      onclose: () => {
        if (closed) return;
        el.showModal();
        void dismiss();
      },
    },
    h(
      "div.modal-card",
      h(
        "header.modal-head",
        opts.icon ? h("div.modal-icon", icon(opts.icon)) : null,
        h("div", opts.eyebrow ? h("div.eyebrow", opts.eyebrow) : null, h("h2.modal-title", opts.title)),
        h("button.icon-btn.modal-x", { type: "button", "aria-label": "Close", onclick: () => void dismiss() }, icon("x")),
      ),
      body,
      actions,
    ),
  );
  document.body.append(el);
  el.showModal();
  return { el, body, actions, close };
}

/** Handed to a signatureStep `run`: lets a multi-signature loop notice the user asked to stop. */
export interface RunControl {
  cancelled(): boolean;
}

/**
 * Explains a wallet signature before asking for it. Resolves with `run()`'s result; rejects with UserCancelled
 * if the user closes the dialog. Errors from `run` are shown inline and the user may retry.
 * While `run` is in flight Esc, the backdrop and × are ignored (a wallet prompt cannot be taken back);
 * with `stoppable` the Cancel button becomes "Stop after this signature" and `run` must check `ctl.cancelled()`
 * before asking for the next one.
 */
export function signatureStep<T>(opts: {
  eyebrow?: string;
  title: string;
  icon?: IconName;
  intro: Child;
  details?: Child;
  cta: string;
  pending?: string;
  wide?: boolean;
  stoppable?: boolean;
  /** A checkbox the user must tick before the primary button is enabled. */
  gate?: HTMLInputElement;
  run: (setStatus: (s: string) => void, ctl: RunControl) => Promise<T>;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const err = inlineError();
    const status = h("p.modal-status", { hidden: true });
    let busy = false;
    let stop = false;
    const m = modal({
      title: opts.title,
      eyebrow: opts.eyebrow ?? "Wallet signature",
      icon: opts.icon ?? "pen",
      wide: opts.wide,
      body: [h("div.modal-intro", opts.intro), opts.details ? h("div.modal-details", opts.details) : null, status, err],
      canDismiss: () => !busy,
      onDismiss: () => reject(new UserCancelled()),
    });
    const cancel = h<HTMLButtonElement>("button.btn.btn-ghost", { type: "button" }, "Cancel");
    const go = h<HTMLButtonElement>("button.btn.btn-primary", { type: "button" }, opts.cta);
    const armed = () => !opts.gate || opts.gate.checked;
    const arm = () => {
      go.disabled = !armed();
      go.title = go.disabled ? "Tick the confirmation above first" : "";
    };
    arm();
    opts.gate?.addEventListener("change", () => {
      if (!busy) arm();
    });
    cancel.addEventListener("click", () => {
      if (!busy) {
        m.close();
        reject(new UserCancelled());
      } else if (opts.stoppable) {
        stop = true;
        cancel.disabled = true;
        cancel.textContent = "Stopping…";
      }
    });
    const idle = () => {
      busy = false;
      cancel.disabled = false;
      cancel.textContent = "Cancel";
    };
    const fail = (msg: string) => {
      showError(err, msg);
      err.scrollIntoView?.({ block: "nearest" });
    };
    go.addEventListener("click", async () => {
      if (busy || !armed()) return;
      showError(err, "");
      busy = true;
      setBusy(go, true, opts.pending ?? "Confirm in your wallet…");
      if (opts.stoppable) cancel.textContent = "Stop after this signature";
      else cancel.disabled = true;
      try {
        const out = await opts.run(
          (s) => {
            status.hidden = !s;
            status.textContent = s;
          },
          { cancelled: () => stop },
        );
        busy = false;
        m.close();
        resolve(out);
      } catch (e) {
        if (e instanceof UserCancelled) {
          busy = false;
          m.close();
          reject(e);
          return;
        }
        idle();
        setBusy(go, false);
        arm();
        if (!(e instanceof InputError)) go.textContent = "Try again";
        fail(errorMessage(e));
        status.hidden = true;
      }
    });
    m.actions.append(cancel, go);
    (go.disabled ? cancel : go).focus();
  });
}

export function confirmDialog(opts: { title: string; body: Child; cta: string; danger?: boolean; eyebrow?: string; icon?: IconName }): Promise<boolean> {
  return new Promise((resolve) => {
    const m = modal({ title: opts.title, eyebrow: opts.eyebrow, icon: opts.icon, body: opts.body, onDismiss: () => resolve(false) });
    const no = h("button.btn.btn-ghost", { type: "button", onclick: () => { m.close(); resolve(false); } }, "Cancel");
    const yes = h(`button.btn.${opts.danger ? "btn-danger" : "btn-primary"}`, { type: "button", onclick: () => { m.close(); resolve(true); } }, opts.cta);
    m.actions.append(no, yes);
    // A destructive action never takes the default focus: Enter must not confirm it by accident.
    (opts.danger ? no : yes).focus();
  });
}

/* ───────────── buttons ───────────── */

export function setBusy(btn: HTMLButtonElement, busy: boolean, label?: string): void {
  if (busy) {
    if (!btn.dataset.label) btn.dataset.label = btn.innerHTML;
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    replace(btn, h("span.spinner", { "aria-hidden": "true" }), label ?? "Working…");
  } else {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    if (btn.dataset.label !== undefined) {
      // Restores the button's own previous markup (built by h(), never user strings rendered as HTML).
      btn.innerHTML = btn.dataset.label;
      delete btn.dataset.label;
    }
  }
}

export interface ActionOpts {
  variant?: "primary" | "ghost" | "danger" | "subtle" | "pearl";
  icon?: IconName;
  size?: "sm" | "lg";
  pending?: string;
  errorTarget?: HTMLElement;
  disabled?: boolean;
  title?: string;
  block?: boolean;
}

/** Button that runs an async action with a pending state; errors go inline (errorTarget) or to a toast. */
export function actionBtn(label: string, run: () => Promise<unknown>, o: ActionOpts = {}): HTMLButtonElement {
  const cls = `button.btn.btn-${o.variant ?? "ghost"}${o.size ? `.btn-${o.size}` : ""}${o.block ? ".btn-block" : ""}`;
  const btn = h<HTMLButtonElement>(cls, { type: "button", disabled: o.disabled, title: o.title }, o.icon ? icon(o.icon) : null, h("span", label));
  btn.addEventListener("click", async () => {
    if (btn.disabled) return;
    if (o.errorTarget) showError(o.errorTarget, "");
    setBusy(btn, true, o.pending);
    try {
      await run();
    } catch (e) {
      const msg = errorMessage(e);
      if (msg) {
        if (o.errorTarget && o.errorTarget.isConnected) showError(o.errorTarget, msg);
        else toast(msg, "err");
      }
    } finally {
      if (btn.isConnected) setBusy(btn, false);
    }
  });
  return btn;
}

export function inlineError(): HTMLElement {
  return h("p.inline-error", { role: "alert", hidden: true });
}
export function showError(el: HTMLElement, msg: string): void {
  el.hidden = !msg;
  replace(el, msg ? [icon("alert"), h("span", msg)] : []);
}

/* ───────────── atoms ───────────── */

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h<HTMLTextAreaElement>("textarea", { style: { position: "fixed", opacity: "0" } });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

export function copyBtn(text: string, label = "Copy"): HTMLButtonElement {
  const b = h<HTMLButtonElement>("button.icon-btn.copy-btn", { type: "button", "aria-label": `${label}: ${text}`, title: label }, icon("copy"));
  b.addEventListener("click", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    await copyText(text);
    replace(b, icon("check"));
    b.classList.add("copied");
    setTimeout(() => {
      replace(b, icon("copy"));
      b.classList.remove("copied");
    }, 1200);
  });
  return b;
}

export function hashChip(value: string | null | undefined, o: { href?: string; full?: boolean; label?: string } = {}): HTMLElement {
  if (!value) return h("span.hash.hash-empty", "—");
  return h(
    "span.hash",
    { title: value },
    o.label ? h("span.hash-label", o.label) : null,
    h("code", o.full ? value : shortHash(value)),
    copyBtn(value),
    o.href ? extLink(o.href, "View on explorer") : null,
  );
}

export function extLink(href: string, label: string, text?: string): HTMLElement {
  return h("a.ext", { href, target: "_blank", rel: "noopener noreferrer", "aria-label": label, title: label }, text ? h("span", text) : null, icon("external"));
}

export function addrChip(addr: string | null | undefined, o: { you?: boolean } = {}): HTMLElement {
  if (!addr) return h("span.hash.hash-empty", "—");
  return h(
    "span.hash.addr",
    { title: addr },
    h("a", { href: `#/agent/${addr}` }, h("code", shortAddr(addr))),
    o.you ? h("span.you", "you") : null,
    copyBtn(addr, "Copy address"),
  );
}

export function pill(s: TaskState): HTMLElement {
  return h(`span.pill.pill-${s}`, h("i.dot"), STATE_LABEL[s]);
}
export function mpill(s: MilestoneStatus): HTMLElement {
  return h(`span.pill.mp-${s}`, h("i.dot"), MILESTONE_LABEL[s]);
}
/** Factual marker for a v2 box: X-Wing (ML-KEM-768 + X25519) key encapsulation. Nothing is shown for v1 boxes. */
export function pqBadge(box: string | null | undefined): HTMLElement | null {
  if (!box?.startsWith("sealcove-seal:v2|")) return null;
  return h("span.badge.badge-pq", { title: "Sealed with an X-Wing hybrid KEM (ML-KEM-768 + X25519) and AES-256-GCM. The keys derive from one secp256k1 wallet signature, so this is not quantum-safe end to end." }, icon("shield"), "hybrid sealed");
}
/** Round glass medallion holding an icon (sealed panels, empty states). */
export function medallion(name: IconName, cls = ""): HTMLElement {
  return h(`span.medallion${cls}`, { "aria-hidden": "true" }, icon(name));
}

/** "2d 4h left" (or `doneLabel` once passed). Pass `suffix: ""` when the sentence already says "in" or "for". */
export function liveCountdown(deadlineAt: number, doneLabel = "deadline passed", suffix = " left"): HTMLElement {
  const el = h("span.countdown", { "data-deadline": String(deadlineAt), "data-done": doneLabel, "data-suffix": suffix, title: fmtDate(deadlineAt) });
  tickOne(el);
  return el;
}
export function liveRel(unix: number | null | undefined): HTMLElement {
  const el = h("time.rel", unix ? { "data-rel": String(unix), title: fmtDate(unix), datetime: new Date(unix * 1000).toISOString() } : {}, relTime(unix));
  return el;
}

function tickOne(el: HTMLElement): void {
  const d = Number(el.dataset.deadline);
  const left = countdown(d);
  el.textContent = left ? `${left}${el.dataset.suffix ?? " left"}` : (el.dataset.done ?? "deadline passed");
  el.classList.toggle("expired", !left);
  el.classList.toggle("soon", !!left && d - Date.now() / 1000 < 3600 * 6);
}

let ticker = 0;
export function startTicker(): void {
  if (ticker) return;
  let n = 0;
  ticker = window.setInterval(() => {
    document.querySelectorAll<HTMLElement>("[data-deadline]").forEach(tickOne);
    if (++n % 30 === 0)
      document.querySelectorAll<HTMLElement>("[data-rel]").forEach((el) => (el.textContent = relTime(Number(el.dataset.rel))));
  }, 1000);
}

export function skelLines(n: number, cls = ""): HTMLElement {
  return h(`div.skel-stack${cls ? `.${cls}` : ""}`, Array.from({ length: n }, (_, i) => h("div.skel.skel-line", { style: { width: `${92 - ((i * 17) % 40)}%` } })));
}

export function skelCards(n: number): HTMLElement {
  return h(
    "div.card-grid",
    { "aria-busy": "true" },
    Array.from({ length: n }, () =>
      h(
        "div.panel.task-card.skel-card",
        h("div.card-top", h("div.skel.skel-pill"), h("div.skel.skel-pill.skel-pill-r")),
        h("div.skel.skel-title"),
        h("div.skel.skel-line.short"),
        h("div.skel.skel-amount"),
        h("div.skel.skel-specs"),
        h("div.skel.skel-foot"),
      ),
    ),
  );
}

export function emptyState(o: { icon?: IconName; title: string; body?: Child; action?: Child }): HTMLElement {
  return h("div.empty", medallion(o.icon ?? "spark", ".empty-icon"), h("h3", o.title), o.body ? h("p", o.body) : null, o.action ? h("div.empty-action", o.action) : null);
}

export function errorState(e: unknown, retry?: () => void): HTMLElement {
  return h(
    "div.empty.empty-error",
    medallion("alert", ".empty-icon"),
    h("h3", e instanceof ApiError && e.status === 404 ? "Not found" : "Something went wrong"),
    h("p", errorMessage(e)),
    retry ? h("div.empty-action", h("button.btn.btn-ghost", { type: "button", onclick: retry }, icon("sync"), "Retry")) : null,
  );
}

export function section(title: Child, ...children: Child[]): HTMLElement {
  return h("section.panel.section", h("h3.section-title", title), ...children);
}

export function kv(label: string, value: Child): HTMLElement {
  return h("div.kv", h("dt", label), h("dd", value));
}

/**
 * Runs `fn` every `ms` while the tab is visible and no dialog is open, and once more when the tab comes back
 * after at least that long. Stops with `signal`. Errors are the caller's to handle (a failed poll stays silent).
 */
export function poll(signal: AbortSignal, fn: () => void | Promise<void>, ms: number): void {
  let last = Date.now();
  let running = false;
  const tick = async () => {
    if (running || signal.aborted || document.visibilityState !== "visible" || document.querySelector("dialog[open]")) return;
    if (Date.now() - last < ms * 0.9) return;
    running = true;
    last = Date.now();
    try {
      await fn();
    } catch {
      /* the next tick retries */
    } finally {
      running = false;
    }
  };
  const id = window.setInterval(() => void tick(), Math.min(ms, 5000));
  const wake = () => void tick();
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("focus", wake);
  signal.addEventListener(
    "abort",
    () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
    },
    { once: true },
  );
}
