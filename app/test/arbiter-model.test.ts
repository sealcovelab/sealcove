import { describe, expect, test } from "bun:test";
import { compareArbiter, disputeFigures, keysRegistered, needsKeys } from "../src/arbiter-model.ts";

const ARB = "0xA6C3B189987529Ca52272a4C1a76aF19319E3022";
const KEY = "0x" + "11".repeat(32);
const PQ = "0x" + "22".repeat(1216);

describe("arbiter model", () => {
  test("keys count as registered only when both halves are there", () => {
    expect(keysRegistered({ arbiterKey: KEY, arbiterKeyPq: PQ })).toBe(true);
    expect(keysRegistered({ arbiterKey: KEY, arbiterKeyPq: null })).toBe(false);
    expect(keysRegistered({ arbiterKey: null, arbiterKeyPq: null })).toBe(false);
  });

  test("the onboarding card is for the arbiter wallet, signed in, without keys: nobody else, never once registered", () => {
    const none = { arbiter: ARB as `0x${string}`, arbiterKey: null, arbiterKeyPq: null, arbiterKeySig: null };
    expect(needsKeys(ARB.toLowerCase(), none)).toBe(true);
    expect(needsKeys(null, none)).toBe(false);
    expect(needsKeys("0x0000000000000000000000000000000000000002", none)).toBe(false);
    const registered = { ...none, arbiterKey: KEY as `0x${string}`, arbiterKeyPq: PQ as `0x${string}` };
    expect(needsKeys(ARB, registered)).toBe(true); // registered but unsigned: clients refuse them
    expect(needsKeys(ARB, { ...registered, arbiterKeySig: `0x${"11".repeat(65)}` })).toBe(false);
  });

  test("the chain check reports a match in any letter case and every difference in full", () => {
    expect(compareArbiter(ARB.toLowerCase(), ARB).state).toBe("match");
    const other = "0x0000000000000000000000000000000000000002";
    const bad = compareArbiter(other, ARB);
    expect(bad.state).toBe("differs");
    expect(bad.text).toContain(other);
    expect(bad.text).toContain(ARB);
  });

  test("dispute figures come straight from the metrics; a median without a sample is a dash, never zero", () => {
    const disputes = { opened: 5, open: 1, resolved: 4, byArbiter: 2, expired: 1, splits: 1, fullToWorker: 1, fullToRequester: 0 };
    const none = disputeFigures({ disputes, timing: { medianLockToReleaseHours: null, medianDeliveryToReleaseHours: null, medianDisputeToResolutionHours: null } });
    expect(none.find((f) => f.label === "Median time to resolve")).toMatchObject({ value: "—" });
    expect(none.find((f) => f.label === "Median time to resolve")?.unit).toBeUndefined();
    expect(none.map((f) => f.value).slice(0, 7)).toEqual(["5", "1", "2", "1", "1", "0", "1"]);
    const some = disputeFigures({ disputes, timing: { medianLockToReleaseHours: null, medianDeliveryToReleaseHours: null, medianDisputeToResolutionHours: 26.4 } });
    expect(some.at(-1)).toMatchObject({ value: "26", unit: "hours" });
    const quick = disputeFigures({ disputes, timing: { medianLockToReleaseHours: null, medianDeliveryToReleaseHours: null, medianDisputeToResolutionHours: 2.25 } });
    expect(quick.at(-1)?.value).toBe("2.3");
  });
});
