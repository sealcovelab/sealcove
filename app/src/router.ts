import { subscribe, type AppState } from "./state.ts";

export interface Ctx {
  signal: AbortSignal;
  /** Subscribe to state changes for the lifetime of this route. */
  onState(fn: (changed: (keyof AppState)[]) => void): void;
}
export type View = (params: string[], ctx: Ctx) => HTMLElement;

export interface Route {
  re: RegExp;
  view: View;
  nav: string;
  title: string;
}

let current: AbortController | null = null;

export function currentPath(): string {
  const raw = location.hash.replace(/^#/, "");
  return raw.split("?")[0] || "/home";
}

export function go(path: string): void {
  if (location.hash === `#${path}`) return;
  location.hash = path;
}

export function mountRouter(routes: Route[], outlet: HTMLElement, onNav: (nav: string) => void, notFound: View): () => void {
  const render = () => {
    current?.abort();
    const ac = new AbortController();
    current = ac;
    const path = currentPath();
    let match: { route: Route; params: string[] } | null = null;
    for (const r of routes) {
      const m = r.re.exec(path);
      if (m) {
        match = { route: r, params: m.slice(1) };
        break;
      }
    }
    const ctx: Ctx = {
      signal: ac.signal,
      onState(fn) {
        const off = subscribe(fn);
        ac.signal.addEventListener("abort", off, { once: true });
      },
    };
    const el = match ? match.route.view(match.params, ctx) : notFound([], ctx);
    document.title = match ? `${match.route.title} · SeaLCove` : "Not found · SeaLCove";
    onNav(match?.route.nav ?? "");
    el.classList.add("page-enter");
    outlet.replaceChildren(el);
    window.scrollTo({ top: 0 });
    const focusTarget = outlet.querySelector<HTMLElement>("h1");
    if (focusTarget) {
      focusTarget.tabIndex = -1;
      focusTarget.focus({ preventScroll: true });
    }
  };
  window.addEventListener("hashchange", render);
  return render;
}
