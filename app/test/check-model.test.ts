import { describe, expect, test } from "bun:test";
import { sha256Hex, toBase64, type Delivery, type DeliveryArtifact } from "@sealcove/core";
import { CHECK_LIMITS, deliveryText } from "../src/check-model.ts";

const file = (name: string, mime: string, bytes: Uint8Array): DeliveryArtifact => ({ name, mime, dataB64: toBase64(bytes), sha256: sha256Hex(bytes) });
const utf8 = (s: string) => new TextEncoder().encode(s);

describe("deliveryText", () => {
  test("sends notes and verified text files only, and names what it left out", () => {
    const d: Delivery = {
      v: 1,
      milestone: 0,
      notes: "Done.",
      artifacts: [
        file("report.md", "text/markdown", utf8("# Three hosts")),
        file("tampered.txt", "text/plain", utf8("swapped bytes")),
        file("photo.png", "image/png", new Uint8Array([137, 80, 78, 71])),
        file("broken.txt", "text/plain", new Uint8Array([0xff, 0xfe, 0xff])),
        { name: "repo", mime: "text/html", url: "https://example.test/repo", sha256: sha256Hex(utf8("x")) },
      ],
    };
    const r = deliveryText(d, [true, false, true, true, null]);
    expect(r.text).toBe("Notes:\nDone.\n\nFile report.md:\n# Three hosts");
    expect(r.skipped).toEqual(["tampered.txt", "photo.png", "broken.txt", "https://example.test/repo"]);
    expect(r.truncated).toBe(false);
  });

  test("cuts a long delivery at the server's limit and says so", () => {
    const r = deliveryText({ v: 1, milestone: 0, notes: "x".repeat(CHECK_LIMITS.delivery), artifacts: [] }, []);
    expect([r.text.length, r.truncated]).toEqual([CHECK_LIMITS.delivery, true]);
  });
});
