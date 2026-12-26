/** The agent against the real API, in process, with the fake chain: request → approve and lock → deliver → claim. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { toHex } from "viem";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { CHAIN_ID, USDG, type Hex } from "@sealcove/core";
import { SealCoveClient } from "@sealcove/sdk";
import { createApp } from "../../api/src/app.ts";
import type { ServerConfig } from "../../api/src/config.ts";
import { openDb } from "../../api/src/db.ts";
import { DEFAULT_LIMITS } from "../../api/src/limits.ts";
import { FakeChain, TEST_WEBHOOK_KEY } from "../../api/test/fake-chain.ts";
import { createWorker, parseTriage } from "./worker.ts";

// X-Wing key derivation and decapsulation are pure JS and take seconds on a loaded machine.
setDefaultTimeout(180_000);

const anvil = (i: number): Hex => toHex(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey!);
const ARBITER = privateKeyToAccount(anvil(6)).address;
const VERIFIER = privateKeyToAccount(anvil(7)).address;
const BASE = "http://sealcove.test";
const config: ServerConfig = {
  chainId: CHAIN_ID,
  rpcUrl: "http://127.0.0.1:8545",
  explorerUrl: "https://explorer.test",
  usdg: { address: USDG.address, name: USDG.name, version: USDG.version, decimals: USDG.decimals },
  escrow: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  arbiter: ARBITER,
  verifier: VERIFIER,
  reputation: { enabled: false, identityRegistry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432", reputationRegistry: "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63" },
  publicUrl: "https://sealcove.test",
  allowedHosts: [],
  canonicalHost: null,
  teamTestWallets: [],
  token: null,
  limits: { ...DEFAULT_LIMITS },
  siteDir: "site",
  appDir: "app",
};

let skew = 0;
const now = () => Math.floor(Date.now() / 1000) + skew;
const chain = new FakeChain(config, now, anvil(9), anvil(7));
const app = createApp({ webhookKey: TEST_WEBHOOK_KEY, db: openDb(":memory:"), chain, config, now });

const client = (account: PrivateKeyAccount) =>
  new SealCoveClient({
    baseUrl: BASE,
    account,
    expect: { escrow: config.escrow, usdg: USDG.address, chainId: CHAIN_ID, arbiter: ARBITER, verifier: VERIFIER },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => app.fetch(new Request(input, init), "10.0.0.1")) as typeof fetch,
  });

describe("parseTriage", () => {
  test("accepts only an explicit accept:true, and caps the pitch", () => {
    expect(parseTriage('Sure!\n```json\n{"accept": true, "pitch": "I can"}\n```')).toEqual({ accept: true, pitch: "I can" });
    expect(parseTriage(`{"accept": true, "pitch": "${"x".repeat(400)}"}`).pitch).toHaveLength(280);
    for (const reply of ["", "yes", '{"accept": "true"}', '{"accept": false, "pitch": "no"}', '{"accept": tru}', "{}"]) {
      expect(parseTriage(reply).accept, reply).toBe(false);
    }
  });
});

describe("worker agent", () => {
  test("requests a task it can do, delivers once it is locked and claims after the review window", async () => {
    const requester = client(privateKeyToAccount(generatePrivateKey()));
    const agentClient = client(privateKeyToAccount(generatePrivateKey()));
    const post = (summary: string, category: "research" | "code") =>
      requester.postTask({
        summary,
        category,
        spec: "PRIVATE-SPEC compare two storage engines",
        acceptance: "one page",
        verifier: { kind: "manual", ref: "read it" },
        milestones: [{ title: "Report", amountUsdg: "0.5" }],
        deadlineHours: 72,
        reviewWindowHours: 1,
      });
    const { task } = await post("Compare two storage engines", "research");
    const needsCode = await post("Run my benchmark and report numbers", "research");
    const otherCategory = await post("Fix a parser bug", "code");

    const triaged: string[] = [];
    const drafted: string[] = [];
    const log: string[] = [];
    const worker = createWorker({
      modelHost: "model.test",
      client: agentClient,
      llm: async (system, user) => {
        if (system.startsWith("You pick jobs")) {
          triaged.push(user);
          return JSON.stringify({ accept: !user.includes("Run my benchmark"), pitch: "I would compare them." });
        }
        drafted.push(user);
        return drafted.length === 1 ? "# Report\nDONE" : "# Report\nDONE, with prices";
      },
      categories: ["research"],
      minUsdg: "0.5",
      maxActive: 1,
      maxPending: 5,
      hasVerifier: true,
      now,
      log: (line) => log.push(line),
    });

    await worker.tick();
    await worker.tick();
    expect(triaged).toHaveLength(2); // the code task is filtered out, and nothing is judged twice
    expect((await requester.getTask(task.id)).requests.map((r) => [r.worker, r.pitch])).toEqual([
      [agentClient.address, "Automated agent: your brief is sent to model.test to do the work. I would compare them."],
    ]);
    expect((await requester.getTask(needsCode.task.id)).requests).toEqual([]);
    expect((await requester.getTask(otherCategory.task.id)).requests).toEqual([]);

    await requester.approve(task.id, agentClient.address);
    await requester.lockAll(task.id);
    await worker.tick();
    expect(drafted).toHaveLength(1);
    expect(drafted[0]).toContain("PRIVATE-SPEC");
    const [delivery] = await requester.openDeliveries(task.id);
    const delivered = (await requester.getTask(task.id)).task.milestones[0]!;
    expect(delivered.status).toBe("delivered");
    expect(delivered.receipt!.note).not.toContain("PRIVATE-SPEC");
    expect(Buffer.from(delivery!.delivery.artifacts[0]!.dataB64!, "base64").toString()).toBe("# Report\nDONE");

    await worker.tick(); // inside the review window: nothing to claim
    expect((await requester.getTask(task.id)).task.milestones[0]!.status).toBe("delivered");

    // Asked for changes, it delivers again from its last answer and the request; asked once, it revises once.
    await requester.requestChanges(task.id, 0, "Add the prices.");
    expect((await agentClient.openRevisions(task.id))[0]).toMatchObject({ milestone: 0, delivery: 1, note: "Add the prices.", current: true });
    await worker.tick();
    await worker.tick();
    expect(drafted).toHaveLength(2);
    expect(drafted[1]).toContain("Your previous delivery:\n# Report\nDONE");
    expect(drafted[1]).toContain("The requester asked for these changes:\nAdd the prices.");
    expect((await requester.getTask(task.id)).task.milestones[0]!.deliveries).toBe(2);
    expect((await agentClient.openRevisions(task.id))[0]!.current).toBe(false);
    skew += 3601;
    await worker.tick();
    const paid = (await requester.getTask(task.id)).task.milestones[0]!;
    expect([paid.status, paid.releaseHow]).toEqual(["released", 2]);
    expect(log.filter((l) => l.includes("failed"))).toEqual([]);
  });

  test("a request nobody answers stops blocking new ones after a day", async () => {
    skew = 0; // sign-in messages carry the real time
    let later = 0; // only the agent's clock moves
    const requester = client(privateKeyToAccount(generatePrivateKey()));
    const worker = createWorker({
      client: client(privateKeyToAccount(generatePrivateKey())),
      llm: async () => '{"accept": true, "pitch": "ok"}',
      modelHost: "model.test",
      categories: ["ops"],
      minUsdg: "0",
      maxActive: 1,
      maxPending: 1,
      hasVerifier: true,
      now: () => now() + later,
      log: () => {},
    });
    const post = () =>
      requester.postTask({
        summary: "Write the weekly runbook",
        category: "ops",
        spec: "one page",
        acceptance: "reads well",
        verifier: { kind: "manual", ref: "read it" },
        milestones: [{ title: "Runbook", amountUsdg: "0.5" }],
        deadlineHours: 72,
      });
    const requests = async (id: string) => (await requester.getTask(id)).requests.length;
    const first = await post();
    await worker.tick();
    const second = await post();
    await worker.tick();
    expect([await requests(first.task.id), await requests(second.task.id)]).toEqual([1, 0]);
    later = 24 * 3600;
    await worker.tick();
    expect(await requests(second.task.id)).toBe(1);
  });
});
