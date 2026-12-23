import { describe, expect, test } from "bun:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { checkKeyBinding, deriveSealingKeys, judgeKeyPin, keyBindingTypedData, memoryKeyPins, sealingMessage, verifyKeyBinding, type Hex } from "../src/index.ts";

async function wallet() {
  const account = privateKeyToAccount(generatePrivateKey());
  const keys = deriveSealingKeys(await account.signMessage({ message: sealingMessage(account.address) }), account.address);
  const signBinding = (key: Hex, keyPq: Hex | null) => account.signTypedData(keyBindingTypedData(account.address, key, keyPq));
  return { account, keys, signBinding };
}

describe("sealing-key bindings", () => {
  test("a wallet's signature over its own keys verifies, with or without a post-quantum key", async () => {
    const w = await wallet();
    const full = await w.signBinding(w.keys.x25519.pub, w.keys.pq.publicKey);
    expect(await verifyKeyBinding(w.account.address, w.keys.x25519.pub, w.keys.pq.publicKey, full)).toBe(true);
    const classic = await w.signBinding(w.keys.x25519.pub, null);
    expect(await verifyKeyBinding(w.account.address, w.keys.x25519.pub, null, classic)).toBe(true);
  });

  test("swapped keys, a stripped post-quantum key, another owner and malformed input all fail", async () => {
    const w = await wallet();
    const other = await wallet();
    const sig = await w.signBinding(w.keys.x25519.pub, w.keys.pq.publicKey);
    // A middleman substituting its own key pair under the victim's signature.
    expect(await verifyKeyBinding(w.account.address, other.keys.x25519.pub, w.keys.pq.publicKey, sig)).toBe(false);
    expect(await verifyKeyBinding(w.account.address, w.keys.x25519.pub, other.keys.pq.publicKey, sig)).toBe(false);
    // Downgrade: the signed binding covers the post-quantum key, so dropping it breaks the signature.
    expect(await verifyKeyBinding(w.account.address, w.keys.x25519.pub, null, sig)).toBe(false);
    // The same signature does not vouch for a different wallet.
    expect(await verifyKeyBinding(other.account.address, w.keys.x25519.pub, w.keys.pq.publicKey, sig)).toBe(false);
    for (const junk of ["0x", "0x12", `0x${"00".repeat(65)}`, `0x${"ff".repeat(65)}`] as Hex[]) {
      expect(await verifyKeyBinding(w.account.address, w.keys.x25519.pub, w.keys.pq.publicKey, junk)).toBe(false);
    }
  });

  test("checkKeyBinding: unsigned is allowed unless required, a wrong signature is always refused", async () => {
    const w = await wallet();
    const other = await wallet();
    const good = await w.signBinding(w.keys.x25519.pub, w.keys.pq.publicKey);
    expect(await checkKeyBinding("the worker", w.account.address, w.keys.x25519.pub, w.keys.pq.publicKey, good)).toBe("signed");
    expect(await checkKeyBinding("the worker", w.account.address, w.keys.x25519.pub, w.keys.pq.publicKey, null)).toBe("unsigned");
    await expect(checkKeyBinding("the worker", w.account.address, w.keys.x25519.pub, w.keys.pq.publicKey, null, true)).rejects.toThrow(/has not signed/);
    // The server swapped the keys but kept the signature it was given.
    await expect(checkKeyBinding("the worker", w.account.address, other.keys.x25519.pub, other.keys.pq.publicKey, good)).rejects.toThrow(/changed them/);
    await expect(checkKeyBinding("the worker", w.account.address, other.keys.x25519.pub, other.keys.pq.publicKey, good, true)).rejects.toThrow(/changed them/);
  });
});

describe("key pins", () => {
  const A = { key: `0x${"aa".repeat(32)}` as Hex, keyPq: `0x${"bb".repeat(1216)}` as Hex };
  const B = { key: `0x${"cc".repeat(32)}` as Hex, keyPq: `0x${"dd".repeat(1216)}` as Hex };

  test("judgeKeyPin: new, same, upgrade, downgrade and changed", () => {
    expect(judgeKeyPin(null, A.key, A.keyPq)).toBe("new");
    expect(judgeKeyPin(A, A.key.toUpperCase().replace("0X", "0x") as Hex, A.keyPq)).toBe("same");
    expect(judgeKeyPin({ key: A.key, keyPq: null }, A.key, A.keyPq)).toBe("upgrade");
    expect(judgeKeyPin(A, A.key, null)).toBe("downgrade");
    expect(judgeKeyPin(A, B.key, B.keyPq)).toBe("changed");
    expect(judgeKeyPin(A, B.key, null)).toBe("downgrade"); // losing the PQ half is reported as such even when the key changed too
    expect(judgeKeyPin({ key: A.key, keyPq: null }, B.key, B.keyPq)).toBe("changed"); // a new X25519 key is not an upgrade
  });

  test("a signed key is pinned on first sight, passes again, and a later different binding is refused until the pin is removed", async () => {
    const w = await wallet();
    const other = await wallet();
    const pins = memoryKeyPins();
    const mine = await w.signBinding(w.keys.x25519.pub, w.keys.pq.publicKey);
    const theirs = await w.signBinding(other.keys.x25519.pub, other.keys.pq.publicKey); // the owner really signed these keys once
    const check = (key: Hex, pq: Hex | null, sig: Hex) => checkKeyBinding("the worker", w.account.address, key, pq, sig, true, pins);

    expect(await check(w.keys.x25519.pub, w.keys.pq.publicKey, mine)).toBe("signed");
    expect(pins.get(w.account.address)).toEqual({ key: w.keys.x25519.pub, keyPq: w.keys.pq.publicKey });
    expect(await check(w.keys.x25519.pub, w.keys.pq.publicKey, mine)).toBe("signed");
    // A validly signed but different key set: a replayed older binding or a real change. Either way a human decides.
    await expect(check(other.keys.x25519.pub, other.keys.pq.publicKey, theirs)).rejects.toThrow(/differ from the ones this client pinned/);
    expect(pins.get(w.account.address)!.key).toBe(w.keys.x25519.pub); // the refused key was not pinned
    pins.delete(w.account.address);
    expect(await check(other.keys.x25519.pub, other.keys.pq.publicKey, theirs)).toBe("signed");
  });

  test("a signed binding that drops the post-quantum key is refused as a downgrade; gaining one is accepted only when signed", async () => {
    const w = await wallet();
    const pins = memoryKeyPins();
    const full = await w.signBinding(w.keys.x25519.pub, w.keys.pq.publicKey);
    const classic = await w.signBinding(w.keys.x25519.pub, null);
    await checkKeyBinding("the worker", w.account.address, w.keys.x25519.pub, w.keys.pq.publicKey, full, true, pins);
    await expect(checkKeyBinding("the worker", w.account.address, w.keys.x25519.pub, null, classic, true, pins)).rejects.toThrow(/dropped its post-quantum key/);

    const fresh = memoryKeyPins();
    await checkKeyBinding("the worker", w.account.address, w.keys.x25519.pub, null, classic, true, fresh);
    // Upgrade with a signature: the pin moves to the new keys.
    expect(await checkKeyBinding("the worker", w.account.address, w.keys.x25519.pub, w.keys.pq.publicKey, full, true, fresh)).toBe("signed");
    expect(fresh.get(w.account.address)!.keyPq).toBe(w.keys.pq.publicKey);
    // Upgrade without one (a lenient client): someone could be adding their own PQ key, so it is refused.
    const lenient = memoryKeyPins();
    await checkKeyBinding("the worker", w.account.address, w.keys.x25519.pub, null, classic, false, lenient);
    await expect(checkKeyBinding("the worker", w.account.address, w.keys.x25519.pub, w.keys.pq.publicKey, null, false, lenient)).rejects.toThrow(/differ from the ones this client pinned/);
    expect(lenient.get(w.account.address)!.keyPq).toBeNull();
  });
});
