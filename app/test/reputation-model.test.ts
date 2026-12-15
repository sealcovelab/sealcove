import { describe, expect, test } from "bun:test";
import type { ReputationAgent } from "@sealcove/core";
import { atomicText, lineProofRoute, reputationMode } from "../src/reputation-model.ts";

const agent = (lines: number | null): ReputationAgent => ({ address: "0x0000000000000000000000000000000000000001", agentId: "1", lines, average: null, lastAt: null });

describe("reputation model", () => {
  test("what the page shows follows what is true, in this order: off, unreadable, no agents, no feedback, ready", () => {
    expect(reputationMode({ enabled: false, available: true, agents: [agent(2)] })).toBe("off");
    expect(reputationMode({ enabled: true, available: false, agents: [agent(null)] })).toBe("unavailable");
    expect(reputationMode({ enabled: true, available: true, agents: [] })).toBe("no-agents");
    expect(reputationMode({ enabled: true, available: true, agents: [agent(0), agent(0)] })).toBe("no-feedback");
    expect(reputationMode({ enabled: true, available: true, agents: [agent(0), agent(3)] })).toBe("ready");
  });

  test("values are shown as the atomic units written on chain", () => {
    expect(atomicText("2500000")).toBe("2,500,000 atomic units");
    expect(atomicText("500000")).toBe("500,000 atomic units");
    expect(atomicText("999")).toBe("999 atomic units");
  });

  test("only feedback tied to one of our milestones links to a proof", () => {
    expect(lineProofRoute({ taskId: "0123456789abcdef" })).toBe("/proof/0123456789abcdef");
    expect(lineProofRoute({ taskId: null })).toBeNull();
  });
});
