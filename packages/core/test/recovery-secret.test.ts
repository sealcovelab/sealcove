import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import { deriveSealingKeys, formatRecoveryCode, newSealingSecret, openBoxAnyText, parseRecoveryCode, sealTo, sealingMessage, type SealingKeys } from "../src/index.ts";

// X-Wing key derivation and decapsulation are pure JS and take seconds on a loaded machine.
setDefaultTimeout(120_000);

const wallet = privateKeyToAccount(`0x${"11".repeat(32)}`);
const signature = await wallet.signMessage({ message: sealingMessage(wallet.address) });
const sealTo2 = (text: string, k: SealingKeys) => sealTo(text, { pub: k.x25519.pub, pqPub: k.pq.publicKey });
const sealTo1 = (text: string, k: SealingKeys) => sealTo(text, { pub: k.x25519.pub });

describe("recovery secret", () => {
  test("without one the keys are exactly what they always were; with one the signature alone opens nothing new", () => {
    const plain = deriveSealingKeys(signature, wallet.address);
    expect(deriveSealingKeys(signature, wallet.address, undefined)).toEqual(plain);
    const secret = newSealingSecret();
    const mine = deriveSealingKeys(signature, wallet.address, secret);
    expect([mine.x25519.pub, mine.pq.publicKey]).not.toContain(plain.x25519.pub);
    expect(mine.pq.publicKey).not.toBe(plain.pq.publicKey);
    // the same secret gives the same keys on another device, a different one does not
    expect(deriveSealingKeys(signature, wallet.address, parseRecoveryCode(formatRecoveryCode(secret))).pq.publicKey).toBe(mine.pq.publicKey);
    expect(deriveSealingKeys(signature, wallet.address, newSealingSecret()).pq.publicKey).not.toBe(mine.pq.publicKey);
    for (const box of [sealTo2("new", mine), sealTo1("new", mine)]) {
      expect(openBoxAnyText(box, mine)).toBe("new");
      expect(() => openBoxAnyText(box, plain)).toThrow();
    }
    // boxes sealed before it was turned on, in both formats, still open
    for (const box of [sealTo2("old", plain), sealTo1("old", plain)]) expect(openBoxAnyText(box, mine)).toBe("old");
    expect(() => openBoxAnyText(sealTo2("x", deriveSealingKeys(signature, wallet.address, newSealingSecret())), mine)).toThrow("different key");
  });

  test("a mistyped or truncated code is refused, spacing and case are not", () => {
    const secret = newSealingSecret();
    const code = formatRecoveryCode(secret);
    expect(parseRecoveryCode(`  ${code.toUpperCase().replace(/-/g, " ")} `)).toEqual(secret);
    const flipped = code.slice(0, 6) + (code[6] === "0" ? "1" : "0") + code.slice(7);
    expect(() => parseRecoveryCode(flipped)).toThrow("checksum");
    for (const bad of [code.slice(0, -1), "", "seal-zz", "0x" + "11".repeat(32)]) expect(() => parseRecoveryCode(bad)).toThrow("not a SeaLCove recovery code");
    expect(() => deriveSealingKeys(signature, wallet.address, new Uint8Array(16))).toThrow("32 bytes");
  });
});
