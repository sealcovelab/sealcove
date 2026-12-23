import { verifyKeyBinding } from "@sealcove/core";
import type { Address } from "viem";
import { bad, signature as signatureOf } from "./http.ts";
import type { Hex } from "@sealcove/core";

/**
 * The optional signature a wallet gives over the sealing keys it publishes (see `keyBindingTypedData` in core).
 * Absent is allowed (older clients, contract wallets); a signature that is present must verify, so the server never
 * stores or serves one that a counterparty would reject.
 */
export async function keyBindingFrom(v: unknown, field: string, owner: Address, key: Hex, keyPq: Hex | null): Promise<Hex | null> {
  if (v === undefined || v === null) return null;
  const sig = signatureOf(v, field);
  if (!(await verifyKeyBinding(owner, key, keyPq, sig))) throw bad(`${field} is not ${owner}'s signature over these sealing keys`);
  return sig;
}
