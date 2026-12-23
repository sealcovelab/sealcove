import type { AppConfig, Hex, SealingKeys } from "@sealcove/core";

export interface AppState {
  config: AppConfig | null;
  /** Address of the SIWE session (cookie), if any. */
  session: Hex | null;
  /** True after the server stopped recognising our session cookie (it expires after 7 days): prompts a fresh sign-in. */
  sessionExpired: boolean;
  /** Account currently exposed by the injected wallet, if connected. */
  account: Hex | null;
  /** Chain id the wallet reports. */
  walletChainId: number | null;
  /** USDG balance (atomic) of the session wallet, read from the configured RPC. */
  balance: bigint | null;
  /** Sealing keys (X25519 + X-Wing), kept in memory only, bound to the address that derived them. */
  /** `binding`: the wallet's signature over the public halves of `key` (`keyBindingTypedData`), null when the wallet would not sign it. */
  sealing: { address: Hex; key: SealingKeys; binding: Hex | null } | null;
  /** The signed-in wallet holds the token (`config.token`); always false without a session or a token. */
  holder: boolean;
}

export const state: AppState = {
  config: null,
  session: null,
  sessionExpired: false,
  account: null,
  walletChainId: null,
  balance: null,
  sealing: null,
  holder: false,
};

type Listener = (changed: (keyof AppState)[]) => void;
const listeners = new Set<Listener>();

export function setState(patch: Partial<AppState>): void {
  const changed = (Object.keys(patch) as (keyof AppState)[]).filter((k) => state[k] !== patch[k]);
  if (!changed.length) return;
  Object.assign(state, patch);
  for (const l of listeners) l(changed);
}

export function subscribe(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function cfg(): AppConfig {
  if (!state.config) throw new Error("app config not loaded");
  return state.config;
}

/** True when the configured RPC is a local dev chain (anvil). */
export function isDevRpc(): boolean {
  const c = state.config;
  if (!c) return false;
  // The server announces its own RPC URL, so it cannot declare itself a dev chain: only a locally served app may.
  const page = location.hostname;
  if (page !== "localhost" && page !== "127.0.0.1" && page !== "[::1]" && !page.endsWith(".localhost")) return false;
  try {
    const host = new URL(c.rpcUrl).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "[::1]" || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

export const sameAddr = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();
