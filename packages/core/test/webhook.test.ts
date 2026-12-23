import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { verifyWebhookSignature, webhookSignature } from "../src/index.ts";

const SIGNING_KEY = "whsec_0123456789abcdef";
const OLD_SIGNING_KEY = "whsec_previous";
const NOW = 1_800_000_000;
const BODY = JSON.stringify({ apiVersion: 1, id: "evt_7", type: "milestone.released", createdAt: NOW, taskId: "abc", note: "héllo ✓" });

// Signed with node:crypto, as the server does, so the check is independent of the verifier's own implementation.
const sign = (secret: string, t: number, body: string | Uint8Array) =>
  createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex");

const verify = (header: string | null | undefined, extra: { secret?: string; rawBody?: string | Uint8Array; now?: number; toleranceSeconds?: number } = {}) =>
  verifyWebhookSignature({ secret: SIGNING_KEY, rawBody: BODY, header, now: NOW, ...extra });

describe("verifyWebhookSignature", () => {
  test("accepts a correct signature and matches the server's node:crypto output", () => {
    const v1 = sign(SIGNING_KEY, NOW, BODY);
    expect(webhookSignature(SIGNING_KEY, NOW, BODY)).toBe(v1);
    expect(verify(`t=${NOW},v1=${v1}`)).toBe(true);
  });

  test("accepts the other signature during a rotation overlap, in either position", () => {
    const fresh = sign(SIGNING_KEY, NOW, BODY);
    const stale = sign(OLD_SIGNING_KEY, NOW, BODY);
    // The receiver may still hold only the previous secret, or only the new one.
    expect(verify(`t=${NOW},v1=${fresh},v1=${stale}`, { secret: OLD_SIGNING_KEY })).toBe(true);
    expect(verify(`t=${NOW},v1=${stale},v1=${fresh}`, { secret: SIGNING_KEY })).toBe(true);
    expect(verify(`t=${NOW},v1=${fresh},v1=${stale}`, { secret: "whsec_other" })).toBe(false);
  });

  test("rejects a changed body, secret or timestamp", () => {
    const v1 = sign(SIGNING_KEY, NOW, BODY);
    expect(verify(`t=${NOW},v1=${v1}`, { rawBody: BODY.replace("abc", "abd") })).toBe(false);
    expect(verify(`t=${NOW},v1=${v1}`, { rawBody: ` ${BODY}` })).toBe(false);
    expect(verify(`t=${NOW},v1=${v1}`, { secret: "whsec_nope" })).toBe(false);
    expect(verify(`t=${NOW - 1},v1=${v1}`)).toBe(false); // t is part of the signed text
  });

  test("takes the raw body as bytes as well as text", () => {
    const bytes = new TextEncoder().encode(BODY);
    expect(verify(`t=${NOW},v1=${sign(SIGNING_KEY, NOW, bytes)}`, { rawBody: bytes })).toBe(true);
    expect(verify(`t=${NOW},v1=${sign(SIGNING_KEY, NOW, BODY)}`, { rawBody: bytes })).toBe(true);
    const bad = bytes.slice();
    bad[3] = bad[3]! ^ 1;
    expect(verify(`t=${NOW},v1=${sign(SIGNING_KEY, NOW, BODY)}`, { rawBody: bad })).toBe(false);
  });

  test("rejects a timestamp outside the tolerance, past or future, and honours an override", () => {
    const at = (t: number) => `t=${t},v1=${sign(SIGNING_KEY, t, BODY)}`;
    expect(verify(at(NOW - 300))).toBe(true);
    expect(verify(at(NOW + 300))).toBe(true);
    expect(verify(at(NOW - 301))).toBe(false);
    expect(verify(at(NOW + 301))).toBe(false);
    expect(verify(at(NOW - 301), { toleranceSeconds: 600 })).toBe(true);
    expect(verify(at(NOW - 31), { toleranceSeconds: 30 })).toBe(false);
    expect(verify(at(NOW - 30), { toleranceSeconds: 30 })).toBe(true);
  });

  test("defaults `now` to the current time", () => {
    const t = Math.floor(Date.now() / 1000);
    const header = `t=${t},v1=${sign(SIGNING_KEY, t, BODY)}`;
    expect(verifyWebhookSignature({ secret: SIGNING_KEY, rawBody: BODY, header })).toBe(true);
    const old = t - 3600;
    expect(verifyWebhookSignature({ secret: SIGNING_KEY, rawBody: BODY, header: `t=${old},v1=${sign(SIGNING_KEY, old, BODY)}` })).toBe(false);
  });

  test("returns false, never throws, on malformed headers", () => {
    const v1 = sign(SIGNING_KEY, NOW, BODY);
    const cases: (string | null | undefined)[] = [
      null,
      undefined,
      "",
      "garbage",
      `v1=${v1}`, // no t
      `t=${NOW}`, // no v1
      `t=,v1=${v1}`,
      `t=abc,v1=${v1}`,
      `t=${NOW}.5,v1=${v1}`,
      `t=-${NOW},v1=${v1}`,
      `t=0x10,v1=${v1}`,
      `t=${NOW},t=${NOW},v1=${v1}`, // duplicate t
      `t=${NOW},v1=${v1.slice(0, 62)}`, // short
      `t=${NOW},v1=${v1}00`, // long
      `t=${NOW},v1=${"z".repeat(64)}`, // not hex
      `t=${NOW},v1=`,
      `t=${NOW},v1`,
      `,,,=,`,
      `t=${NOW};v1=${v1}`,
      `t=${"9".repeat(400)},v1=${v1}`,
    ];
    for (const h of cases) expect(verify(h)).toBe(false);
    expect(verify(`t=${NOW},v1=${v1}`, { secret: "" })).toBe(false);
  });

  test("skips unusable v1 entries and unknown keys instead of failing the header", () => {
    const v1 = sign(SIGNING_KEY, NOW, BODY);
    expect(verify(`v0=ignored, t=${NOW}, v1=nothex, v1=${v1.slice(2)}, v2=${v1}, v1=${v1.toUpperCase()}`)).toBe(true);
    expect(verify(`v2=${v1},t=${NOW},v1=short`)).toBe(false);
  });
});
