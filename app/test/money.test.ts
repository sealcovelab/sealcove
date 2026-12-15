import { describe, expect, test } from "bun:test";
import { formatUsdg } from "@sealcove/core";
import { sumAtomic, usdgText } from "../src/format.ts";

describe("USDG sums are exact", () => {
  test("1.1 + 2.2 + 0.5 is 3.8, not a float artefact", () => {
    // The lock modal used to sum with Number(), giving 3.8000000000000003 in the title.
    expect(["1.1", "2.2", "0.5"].reduce((s, v) => s + Number(v), 0)).not.toBe(3.8);
    expect(usdgText(formatUsdg(sumAtomic(["1.1", "2.2", "0.5"])))).toBe("3.8");
  });
  test("keeps the sixth decimal and normalises inputs", () => {
    expect(sumAtomic(["0.000001", "0.000002", "5.0"])).toBe(5_000_003n);
    expect(sumAtomic([])).toBe(0n);
  });
  test("rejects amounts that are not USDG decimals", () => {
    expect(() => sumAtomic(["1e3"])).toThrow();
    expect(() => sumAtomic(["1.0000001"])).toThrow();
  });
});
