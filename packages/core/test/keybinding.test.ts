import { describe, expect, test } from "bun:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { checkKeyBinding, deriveSealingKeys, keyBindingTypedData, sealingMessage, verifyKeyBinding, type Hex } from "../src/index.ts";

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
