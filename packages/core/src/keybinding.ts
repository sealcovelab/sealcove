import { recoverTypedDataAddress, getAddress, type Address } from "viem";
import { type Hex, isHex } from "./bytes.ts";

/**
 * A sealing-key binding is the owner wallet's own signature over the sealing keys it publishes. Without it the SeaLCove
 * server is the only directory of keys: a malicious server could hand a requester another key (or drop the
 * post-quantum key) and read the brief. With it, whoever seals to a counterparty checks the signature against that
 * counterparty's wallet address, which the server cannot forge.
 *
 * The domain has no chain and no contract: the statement is only "this wallet publishes these keys", and the signed
 * fields are the whole message.
 */
export const KEY_BINDING_DOMAIN = { name: "SeaLCove Sealing Keys", version: "1" } as const;

/** The signature of an ECDSA wallet: 65 bytes. Contract wallets (ERC-1271) cannot bind keys this way and stay "unsigned". */
const SIGNATURE_BYTES = 65;

/** Typed data for `account.signTypedData(...)`. `keyPq` is the X-Wing public key, or null for a wallet without one. */
export function keyBindingTypedData(owner: Address, key: Hex, keyPq: Hex | null) {
  return {
    domain: KEY_BINDING_DOMAIN,
    types: {
      SealingKeys: [
        { name: "owner", type: "address" },
        { name: "key", type: "bytes" },
        { name: "keyPq", type: "bytes" },
      ],
    },
    primaryType: "SealingKeys" as const,
    message: { owner: getAddress(owner), key, keyPq: keyPq ?? ("0x" as Hex) },
  };
}

/** True when `signature` is `owner`'s signature over exactly these keys. Never throws: a malformed signature is just false. */
export async function verifyKeyBinding(owner: Address, key: Hex, keyPq: Hex | null, signature: Hex): Promise<boolean> {
  if (!isHex(signature, SIGNATURE_BYTES)) return false;
  try {
    const signer = await recoverTypedDataAddress({ ...keyBindingTypedData(owner, key, keyPq), signature });
    return signer.toLowerCase() === owner.toLowerCase();
  } catch {
    return false;
  }
}

/** What a client concluded about a counterparty's key: bound to their wallet by their own signature, or only the server's word. */
export type KeyTrust = "signed" | "unsigned";

/**
 * The check every client runs before it seals something to a counterparty's key. A signature that is present must
 * verify (a bad one means the server or the counterparty published keys the wallet never signed: refuse). A missing
 * signature is `"unsigned"`, unless `require` is set, which refuses it.
 */
export async function checkKeyBinding(
  who: string,
  owner: Address,
  key: Hex,
  keyPq: Hex | null,
  signature: Hex | null | undefined,
  require = false,
): Promise<KeyTrust> {
  if (!signature) {
    if (require) throw new Error(`${who} has not signed its sealing keys, and this client requires a signature`);
    return "unsigned";
  }
  if (!(await verifyKeyBinding(owner, key, keyPq, signature))) {
    throw new Error(`${who}'s sealing keys do not match the signature of their wallet: the server (or a middleman) changed them`);
  }
  return "signed";
}
