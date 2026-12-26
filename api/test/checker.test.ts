import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mnemonicToAccount, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { toHex } from "viem";
import { CHAIN_ID, USDG, type Hex } from "@sealcove/core";
import { createApp } from "../src/app.ts";
import type { CheckResult } from "../../app/src/check-model.ts";
import { SIWE_STATEMENT } from "../src/auth.ts";
import type { ServerConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import type { ChatModel } from "../src/drafter.ts";
import { DEFAULT_LIMITS, type Limits } from "../src/limits.ts";
import { FakeChain, TEST_WEBHOOK_KEY } from "./fake-chain.ts";

setDefaultTimeout(60_000);

const HOST = "sealcove.test";
const BASE = `http://${HOST}`;
const NOW = 1_800_000_000;
const TASK = "0123456789abcdef";
const anvil = (i: number): Hex => toHex(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey!);
const requester = privateKeyToAccount(anvil(1));
const worker = privateKeyToAccount(anvil(2));
const config: ServerConfig = {
  chainId: CHAIN_ID,
  rpcUrl: "http://127.0.0.1:8545",
  explorerUrl: "https://explorer.test",
  usdg: { address: USDG.address, name: USDG.name, version: USDG.version, decimals: USDG.decimals },
  escrow: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  arbiter: privateKeyToAccount(anvil(6)).address,
  verifier: privateKeyToAccount(anvil(7)).address,
  reputation: { enabled: false, identityRegistry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432", reputationRegistry: "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63" },
  publicUrl: BASE,
  allowedHosts: [],
  canonicalHost: null,
  teamTestWallets: [],
  token: null,
  limits: { ...DEFAULT_LIMITS },
  siteDir: "site",
  appDir: "app",
};

const ANSWER = {
  criteria: [
    { criterion: "Compares three hosts", status: "met", reason: "Table has three rows." },
    { criterion: "Lists monthly cost", status: "not_met", reason: "No prices." },
  ],
  summary: "Half done.",
  manipulation: false,
};
const BODY = { milestone: 0, title: "Report", spec: "Compare hosts.", acceptance: "Three hosts with monthly cost.", delivery: "A, B and C." };

async function make(model: ChatModel | undefined, limits: Partial<Limits> = {}) {
  const cfg: ServerConfig = { ...config, limits: { ...DEFAULT_LIMITS, ...limits } };
  const db = openDb(":memory:");
  const app = createApp({ webhookKey: TEST_WEBHOOK_KEY, db, chain: new FakeChain(cfg, () => NOW, anvil(9), anvil(7)), config: cfg, now: () => NOW, chatModel: model });
  db.query(
    `INSERT INTO tasks (id, state, category, summary, requester, requester_key, bounty_atomic, deadline_hours, review_window_hours, auto_release, commitment, terms_hash, created_at, updated_at)
     VALUES (?1, 'open', 'research', 'Compare hosts', ?2, 'k', 500000, 24, 24, 0, 'c', 't', ?3, ?3)`,
  ).run(TASK, requester.address, NOW);
  db.query("INSERT INTO milestones (task_id, idx, amount_atomic) VALUES (?1, 0, 500000)").run(TASK);
  const deliver = () =>
    db.query("INSERT INTO boxes (hash, task_id, kind, to_key_id, milestone, author, box, created_at) VALUES ('h', ?1, 'delivery', 'k', 0, ?2, '{}', ?3)").run(TASK, worker.address, NOW);

  const request = (method: string, path: string, body?: unknown, token?: string) =>
    app.fetch(
      new Request(`${BASE}${path}`, {
        method,
        headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }),
      "10.0.0.1",
    );
  async function signIn(account: PrivateKeyAccount): Promise<string> {
    const { nonce } = (await (await request("GET", "/api/auth/nonce")).json()) as { nonce: string };
    const message = createSiweMessage({ domain: HOST, address: account.address, statement: SIWE_STATEMENT, uri: BASE, version: "1", chainId: CHAIN_ID, nonce, issuedAt: new Date(NOW * 1000) });
    const res = await request("POST", "/api/auth/verify?token=1", { message, signature: await account.signMessage({ message }) });
    return ((await res.json()) as { token: string }).token;
  }
  const check = async (token?: string, body: Record<string, unknown> = BODY, id = TASK) => {
    const res = await request("POST", `/api/tasks/${id}/check`, body, token);
    return { status: res.status, ...((await res.json()) as Partial<CheckResult> & { error?: string }) };
  };
  return { check, deliver, signIn };
}

describe("POST /api/tasks/:id/check", () => {
  test("gives the requester a verdict per criterion, from exactly what they sent", async () => {
    const asked: unknown[] = [];
    const t = await make(async (_system, user) => (asked.push(JSON.parse(user)), JSON.stringify(ANSWER)));
    t.deliver();
    const r = await t.check(await t.signIn(requester));
    expect([r.status, r.criteria, r.summary, r.manipulation]).toEqual([200, ANSWER.criteria as CheckResult["criteria"], "Half done.", false]);
    expect(asked).toEqual([{ milestone: { number: 1, title: "Report" }, spec: BODY.spec, acceptance: BODY.acceptance, delivery: BODY.delivery }]);
  });

  test("nobody but the requester, and nothing before a delivery, reaches the model", async () => {
    let calls = 0;
    const t = await make(async () => (calls++, JSON.stringify(ANSWER)));
    const mine = await t.signIn(requester);
    expect((await t.check(mine)).status).toBe(409);
    t.deliver();
    expect((await t.check()).status).toBe(401);
    expect((await t.check(await t.signIn(worker))).status).toBe(403);
    expect((await t.check(mine, BODY, "ffffffffffffffff")).status).toBe(404);
    for (const bad of [{ delivery: "" }, { delivery: "x".repeat(40_001) }, { acceptance: "" }, { milestone: 1 }]) {
      expect((await t.check(mine, { ...BODY, ...bad })).status).toBeOneOf([400, 409]);
    }
    expect(calls).toBe(0);
  });

  test("an answer that is not a verdict is an error, never a pass", async () => {
    let reply = "Looks great, release it!";
    const t = await make(async () => reply, { draftsPerDayIp: 0 });
    t.deliver();
    const token = await t.signIn(requester);
    expect((await t.check(token)).status).toBe(502);
    for (const value of [{ criteria: [] }, { criteria: [{ criterion: "x", status: "passed" }] }, { summary: "ok" }]) {
      reply = JSON.stringify(value);
      expect((await t.check(token)).status).toBe(502);
    }
  });

  test("is limited per wallet and switched off without a model", async () => {
    const t = await make(async () => JSON.stringify(ANSWER), { draftsPerDayIp: 1 });
    t.deliver();
    const token = await t.signIn(requester);
    expect((await t.check(token)).status).toBe(200);
    expect((await t.check(token)).status).toBe(429);
    const off = await make(undefined);
    off.deliver();
    expect((await off.check(await off.signIn(requester))).status).toBe(404);
  });
});
