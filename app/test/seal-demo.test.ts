import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { openBoxAnyText } from "@sealcove/core";
import { openAsStranger, openTampered, sealDemo, throwawayKeys } from "../src/seal-demo-model.ts";

// X-Wing key generation and decapsulation are pure JS and take seconds on a loaded machine.
setDefaultTimeout(120_000);

describe("sealing demo", () => {
  test("only the agent reads the private text, and neither a stranger nor a changed box gets through", () => {
    const agent = throwawayKeys();
    const stranger = throwawayKeys();
    const salt = `0x${"11".repeat(32)}` as const;
    const r = sealDemo("Compare carriers", "negotiated rate 4.10", agent, salt);
    expect(r.opened).toBe("negotiated rate 4.10");
    expect(r.box).toStartWith("sealcove-seal:v2|");
    expect(atob(r.box.split("|")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).not.toContain("4.10");
    expect(() => openBoxAnyText(r.box, stranger)).toThrow();
    expect(openAsStranger(r.box, stranger)).toBe("box failed to decrypt");
    expect(openTampered(r.box, agent)).toBe("box failed to decrypt");
    // The public hash follows the private text.
    expect(sealDemo("Compare carriers", "negotiated rate 4.11", agent, salt).commitment).not.toBe(r.commitment);
  });
});
