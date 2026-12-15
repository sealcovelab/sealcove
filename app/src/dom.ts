/** Tiny DOM helpers. Every string goes through textContent / setAttribute — never innerHTML. */

export type Child = Node | string | number | boolean | null | undefined | Child[];
export type Props = Record<string, unknown>;

const PROPERTY_KEYS: Record<string, true> = { value: true, checked: true, disabled: true, selected: true, indeterminate: true, multiple: true };

function isProps(v: unknown): v is Props {
  return v != null && typeof v === "object" && !(v instanceof Node) && !Array.isArray(v);
}

/**
 * `h("div.card.glass", { onclick }, "text", child)` — selector may carry classes.
 * `on*` function props become listeners; value/checked/disabled are set as properties.
 */
export function h<T extends HTMLElement = HTMLElement>(sel: string, props?: Props | Child, ...children: Child[]): T {
  const [tag, ...classes] = sel.split(".");
  const el = document.createElement(tag || "div");
  if (classes.length) el.className = classes.join(" ");
  if (isProps(props)) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      else if (k === "class") el.className = [el.className, String(v)].filter(Boolean).join(" ");
      else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else if (PROPERTY_KEYS[k]) (el as unknown as Record<string, unknown>)[k] = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  } else if (props !== undefined) {
    children.unshift(props as Child);
  }
  append(el, children);
  return el as T;
}

export function append(el: Node, children: Child[]): void {
  for (const c of children) {
    if (c == null || c === false || c === true) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function frag(...children: Child[]): DocumentFragment {
  const f = document.createDocumentFragment();
  append(f, children);
  return f;
}

export function replace(el: Element, ...children: Child[]): void {
  el.replaceChildren();
  append(el, children);
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ESC[c]!);

/** Element whose markup comes from a string that is already safe (escaped by the caller, e.g. markdown.ts). */
export function safeHtml(sel: string, trustedMarkup: string): HTMLElement {
  const el = h(sel);
  el.innerHTML = trustedMarkup;
  return el;
}
