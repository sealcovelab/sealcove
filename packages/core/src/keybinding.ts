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

/** The keys a client last accepted for one wallet. */
export interface KeyPin {
  key: Hex;
  keyPq: Hex | null;
}

/** Where a client keeps its pins. Synchronous on purpose: a pin is a few hundred bytes and must be written before the key is used. */
export interface KeyPinStore {
  get(owner: Address): KeyPin | null;
  set(owner: Address, pin: KeyPin): void;
  delete(owner: Address): void;
}

/** A pin store that lives as long as the process. Pass a persistent one (a file, localStorage) to keep pins across restarts. */
export function memoryKeyPins(): KeyPinStore {
  const pins = new Map<string, KeyPin>();
  return {
    get: (owner) => pins.get(owner.toLowerCase()) ?? null,
    set: (owner, pin) => void pins.set(owner.toLowerCase(), pin),
    delete: (owner) => void pins.delete(owner.toLowerCase()),
  };
}

export type PinVerdict = "new" | "same" | "upgrade" | "downgrade" | "changed";

/**
 * Compares the keys a counterparty presents now with the ones pinned earlier. A wallet's keys are a deterministic
 * function of its signature, so they do not change in normal use: any difference is either a replayed older binding
 * (a signature is valid forever) or a real key change, and both need a human. Losing the post-quantum key is called out
 * separately because it is the downgrade an attacker wants.
 */
export function judgeKeyPin(pinned: KeyPin | null | undefined, key: Hex, keyPq: Hex | null): PinVerdict {
  if (!pinned) return "new";
  const same = (a: string | null, b: string | null) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();
  if (same(pinned.key, key) && same(pinned.keyPq, keyPq)) return "same";
  if (pinned.keyPq && !keyPq) return "downgrade";
  // The same X25519 key that gained a post-quantum half: a wallet moving to a newer client. Only a signed binding may do it.
  if (!pinned.keyPq && keyPq && same(pinned.key, key)) return "upgrade";
  return "changed";
}

/** What a client concluded about a counterparty's key: bound to their wallet by their own signature, or only the server's word. */
export type KeyTrust = "signed" | "unsigned";

/**
 * The check every client runs before it seals something to a counterparty's key. A signature that is present must
 * verify (a bad one means the server or the counterparty published keys the wallet never signed: refuse). A missing
 * signature is `"unsigned"`, unless `require` is set, which refuses it.
 */
async function checkSignature(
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

/**
 * The check every client runs before it seals something to a counterparty's key: the owner's signature
 * (`checkSignature`: a wrong one is always refused, a missing one is refused when `require` is set) and, with a pin
 * store, the pin. A key seen for the first time is pinned; the same key passes; a different key, or one that lost its
 * post-quantum half, is refused until a human removes the pin (`pins.delete(owner)`) after checking with the owner.
 */
export async function checkKeyBinding(
  who: string,
  owner: Address,
  key: Hex,
  keyPq: Hex | null,
  signature: Hex | null | undefined,
  require = false,
  pins?: KeyPinStore,
): Promise<KeyTrust> {
  const trust = await checkSignature(who, owner, key, keyPq, signature, require);
  if (!pins) return trust;
  const verdict = judgeKeyPin(pins.get(owner), key, keyPq);
  if (verdict === "new" || (verdict === "upgrade" && trust === "signed")) pins.set(owner, { key, keyPq });
  else if (verdict === "downgrade") {
    throw new Error(`${who} (${owner}) has dropped its post-quantum key since this client first saw it: refusing to seal to a weaker key. If the wallet really changed, confirm it with the owner and remove the pin for ${owner}`);
  } else if (verdict === "changed" || verdict === "upgrade") {
    throw new Error(`${who}'s (${owner}) sealing keys differ from the ones this client pinned: either an older signed binding is being replayed or the wallet changed keys. Confirm it with the owner, then remove the pin for ${owner}`);
  }
  return trust;
}
