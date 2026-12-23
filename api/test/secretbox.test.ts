import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSealed, loadWebhookKey, openSecret, sealSecret } from "../src/secretbox.ts";

const key = Buffer.alloc(32, 1);
const ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

describe("sealed secrets", () => {
  test("round trip; every seal is different", () => {
    const a = sealSecret(key, "whsec_abc", ADDRESS);
    const b = sealSecret(key, "whsec_abc", ADDRESS);
    expect(isSealed(a)).toBe(true);
    expect(a).not.toContain("whsec_abc");
    expect(a).not.toBe(b);
    expect(openSecret(key, a, ADDRESS)).toBe("whsec_abc");
    expect(openSecret(key, b, ADDRESS)).toBe("whsec_abc");
  });

  test("a changed byte, another owner, another key or a clear value does not open", () => {
    const sealed = sealSecret(key, "whsec_abc", ADDRESS);
    const raw = Buffer.from(sealed.slice(5), "base64");
    raw[raw.length - 20]! ^= 1;
    expect(() => openSecret(key, `enc1:${raw.toString("base64")}`, ADDRESS)).toThrow();
    expect(() => openSecret(key, sealed, "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC")).toThrow();
    expect(() => openSecret(Buffer.alloc(32, 2), sealed, ADDRESS)).toThrow();
    expect(() => openSecret(key, "whsec_abc", ADDRESS)).toThrow();
    expect(() => openSecret(key, "enc1:AAAA", ADDRESS)).toThrow();
  });
});

describe("webhook key", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "sealcove-key-"));

  test("the environment wins and must be 64 hex characters", () => {
    expect(loadWebhookKey({ WEBHOOK_ENCRYPTION_KEY: "ab".repeat(32) }, "/nonexistent/x.db")).toEqual(Buffer.from("ab".repeat(32), "hex"));
    for (const bad of ["ab".repeat(31), "zz".repeat(32), "ab".repeat(33)]) expect(() => loadWebhookKey({ WEBHOOK_ENCRYPTION_KEY: bad }, "/nonexistent/x.db")).toThrow(/WEBHOOK_ENCRYPTION_KEY/);
  });

  test("without it a key file beside the database is created once, private, and reused", () => {
    const d = dir();
    const first = loadWebhookKey({}, join(d, "sealcove.db"));
    expect(first.length).toBe(32);
    const file = join(d, "webhook.key");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8").trim()).toBe(first.toString("hex"));
    expect(loadWebhookKey({}, join(d, "sealcove.db"))).toEqual(first);
    expect(loadWebhookKey({ WEBHOOK_KEY_FILE: file }, "/elsewhere/x.db")).toEqual(first);
  });

  test("a damaged key file is an error, never silently replaced", () => {
    const d = dir();
    writeFileSync(join(d, "webhook.key"), "not a key\n");
    expect(() => loadWebhookKey({}, join(d, "sealcove.db"))).toThrow(/64 hex/);
    expect(readFileSync(join(d, "webhook.key"), "utf8")).toBe("not a key\n");
  });
});
