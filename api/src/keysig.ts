import { verifyKeyBinding } from "@sealcove/core";
import type { Address } from "viem";
import { bad, signature as signatureOf } from "./http.ts";
import type { Hex } from "@sealcove/core";

/**
 * The signature a wallet gives over the sealing keys it publishes (see `keyBindingTypedData` in core). It is required:
 * a key without it is only the server's word, which is exactly what counterparties must not have to trust. It is checked
 * here so the server never stores or serves one a counterparty would reject. Records from before the requirement have
 * none; clients refuse those unless told otherwise.
 */
export async function keyBindingFrom(v: unknown, field: string, owner: Address, key: Hex, keyPq: Hex | null): Promise<Hex> {
  if (v === undefined || v === null) {
    throw bad(`${field} is required: sign your sealing keys (EIP-712 SealingKeys, \`keyBindingTypedData\` in @sealcove/core; SDK and MCP 0.3 or newer do it for you)`);
  }
  const sig = signatureOf(v, field);
  if (!(await verifyKeyBinding(owner, key, keyPq, sig))) throw bad(`${field} is not ${owner}'s signature over these sealing keys`);
  return sig;
}
