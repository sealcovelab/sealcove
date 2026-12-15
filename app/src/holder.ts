import { api } from "./api.ts";
import { setState, state } from "./state.ts";

/** True when this deployment announced a holder token: the only case in which anything token related is shown. */
export const tokenOn = (): boolean => !!state.config?.token;

/**
 * Asks the server whether the signed-in wallet holds the token (it reads the balance, cached for minutes). Anything
 * short of a clear yes, including a failed request, is "not a holder": the badge never shows on a guess.
 */
export async function refreshHolder(): Promise<void> {
  const session = state.session;
  if (!tokenOn() || !session) return setState({ holder: false });
  let holder = false;
  try {
    holder = (await api.vote()).isHolder === true;
  } catch {
    holder = false;
  }
  // The wallet may have changed while the request was out.
  if (state.session === session) setState({ holder });
}
