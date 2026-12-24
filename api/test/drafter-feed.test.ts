import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { toHex, type Address } from "viem";
import { CHAIN_ID, USDG, type Hex } from "@sealcove/core";
import { createApp, type AppOptions } from "../src/app.ts";
import type { ServerConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { DEFAULT_LIMITS, type Limits } from "../src/limits.ts";
import { FakeChain, TEST_WEBHOOK_KEY } from "./fake-chain.ts";

setDefaultTimeout(60_000);

const anvil = (i: number): Hex => toHex(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey!);
const TEAM = privateKeyToAccount(anvil(3)).address;
const OUTSIDER = privateKeyToAccount(anvil(4)).address;
const config: ServerConfig = {
  chainId: CHAIN_ID,
  rpcUrl: "http://127.0.0.1:8545",
  explorerUrl: "https://explorer.test",
  usdg: { address: USDG.address, name: USDG.name, version: USDG.version, decimals: USDG.decimals },
  escrow: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  arbiter: privateKeyToAccount(anvil(6)).address,
  verifier: privateKeyToAccount(anvil(7)).address,
  reputation: { enabled: false, identityRegistry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432", reputationRegistry: "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63" },
  publicUrl: "https://sealcove.test",
  allowedHosts: [],
  canonicalHost: null,
  teamTestWallets: [TEAM],
  token: null,
  limits: { ...DEFAULT_LIMITS },
  siteDir: "site",
  appDir: "app",
};

const GOOD = {
  summary: "Compare three small web hosts",
  category: "research",
  spec: "Compare cost and limits of three hosts.",
  acceptance: "One page with a table.",
  verifier: { kind: "manual", ref: "I read it" },
  milestones: [{ title: "Report", amountUsdg: 4 }], // a number, as models like to write it
  deadlineHours: 48,
  autoRelease: true,
};
const NEED = "I need a short comparison of hosting options.";

function make(o: Partial<AppOptions> & { limits?: Partial<Limits> } = {}, extra: Partial<ServerConfig> = {}) {
  const now = () => 1_800_000_000;
  const cfg: ServerConfig = { ...config, ...extra, limits: { ...DEFAULT_LIMITS, ...o.limits } };
  const db = openDb(":memory:");
  const chain = new FakeChain(cfg, now, anvil(9), anvil(7));
  const app = createApp({ webhookKey: TEST_WEBHOOK_KEY, db, chain, config: cfg, now, draftModel: o.draftModel });
  const draft = async (need: unknown, ip = "10.0.0.1") => {
    const res = await app.fetch(new Request("http://sealcove.test/api/draft", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ need }) }), ip);
    const json = (await res.json()) as { error?: string; draft?: Record<string, unknown> };
    return { status: res.status, ...json };
  };
  const get = async (path: string) => app.fetch(new Request(`http://sealcove.test${path}`), "10.0.0.2");
  return { app, db, now, draft, get };
}

describe("POST /api/draft", () => {
  test("is off without a model", async () => {
    const t = make();
    expect((await t.draft(NEED)).status).toBe(404);
    expect(((await (await t.get("/api/config")).json()) as { drafter: unknown }).drafter).toBeNull();
  });

  test("returns a draft the Post form accepts: amounts as strings, never auto-release", async () => {
    const asked: string[] = [];
    const t = make({ draftModel: async (_system, user) => (asked.push(user), "```json\n" + JSON.stringify(GOOD) + "\n```") });
    const r = await t.draft(NEED);
    expect(r.status).toBe(200);
    expect(asked).toEqual([NEED]);
    expect(r.draft).toMatchObject({ kind: "sealcove-task-draft:v1", summary: GOOD.summary, milestones: [{ title: "Report", amountUsdg: "4" }], deadlineHours: 48, reviewWindowHours: 72, autoRelease: false });
  });

  test("refuses a bad description without asking the model, and a draft over the cap or not JSON", async () => {
    let reply = JSON.stringify({ ...GOOD, milestones: [{ title: "All", amountUsdg: "51" }] });
    let calls = 0;
    const t = make({ draftModel: async () => (calls++, reply), limits: { draftsPerDayIp: 0 } });
    for (const need of ["too short", "x".repeat(2001), 5, undefined]) expect((await t.draft(need)).status).toBe(400);
    expect(calls).toBe(0);
    expect((await t.draft(NEED)).status).toBe(502);
    reply = "Sorry, I cannot.";
    expect((await t.draft(NEED)).status).toBe(502);
    const down = make({ draftModel: async () => Promise.reject(new Error("secret upstream detail")) });
    const r = await down.draft(NEED);
    expect([r.status, r.error?.includes("secret")]).toEqual([502, false]);
  });

  test("counts each call: per address, then against one daily total", async () => {
    let calls = 0;
    const t = make({ draftModel: async () => (calls++, JSON.stringify(GOOD)), limits: { draftsPerDayIp: 2, draftsPerDayTotal: 3 } });
    expect((await t.draft(NEED)).status).toBe(200);
    expect((await t.draft(NEED)).status).toBe(200);
    expect((await t.draft(NEED)).status).toBe(429);
    expect((await t.draft(NEED, "10.0.0.9")).status).toBe(200);
    expect((await t.draft(NEED, "10.0.0.10")).status).toBe(429);
    expect(calls).toBe(3);
  });
});

describe("GET /feed.xml", () => {
  let n = 0;
  function task(t: ReturnType<typeof make>, requester: Address, summary: string, createdAt: number): string {
    const id = `a${String(++n).padStart(15, "0")}`;
    t.db
      .query(
        `INSERT INTO tasks (id, state, category, summary, requester, requester_key, bounty_atomic, deadline_hours, review_window_hours, auto_release, commitment, terms_hash, created_at, updated_at)
         VALUES (?1, 'open', 'research', ?2, ?3, 'k', 500000, 24, 24, 0, 'c', 't', ?4, ?4)`,
      )
      .run(id, summary, requester, createdAt);
    t.db.query("INSERT INTO milestones (task_id, idx, amount_atomic) VALUES (?1, 0, 500000)").run(id);
    return id;
  }

  test("lists open tasks, newest first, as well-formed Atom with hostile text escaped and team tests labelled", async () => {
    const t = make();
    const old = task(t, TEAM, "Team chore", t.now() - 7200);
    const fresh = task(t, OUTSIDER, `Price <script>&"quotes"\u0001 now`, t.now() - 60);
    const res = await t.get("/feed.xml");
    expect([res.status, res.headers.get("content-type")]).toEqual([200, "application/atom+xml; charset=utf-8"]);
    const xml = await res.text();
    expect(xml).toStartWith('<?xml version="1.0" encoding="utf-8"?>');
    expect(xml).not.toContain("<script>");
    expect(xml).not.toContain("\u0001");
    expect(xml).toContain("Price &#60;script&#62;&#38;&#34;quotes&#34; now</title>");
    expect(xml).toContain("[team test] Open task, 0.5 USDG: Team chore");
    expect(xml).toContain(`href="https://sealcove.test/app/#/task/${fresh}"`);
    expect(xml.indexOf(fresh)).toBeLessThan(xml.indexOf(old));
  });

  test("keeps tasks in the holders' first-look window out", async () => {
    const t = make({}, { token: { address: "0x00000000000000000000000000000000000000cc", symbol: "SEAL", holderMin: 1, firstLookMinutes: 30, limitMultiplier: 3, balanceCacheSeconds: 0 } });
    const hidden = task(t, OUTSIDER, "Only holders yet", t.now() - 60);
    const shown = task(t, OUTSIDER, "Public already", t.now() - 3600);
    const xml = await (await t.get("/feed.xml")).text();
    expect(xml).toContain(shown);
    expect(xml).not.toContain(hidden);
  });
});
