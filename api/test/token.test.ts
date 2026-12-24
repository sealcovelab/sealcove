import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import {
  CHAIN_ID,
  USDG,
  commitmentOf,
  deriveSealingKeys,
  keyBindingTypedData,
  newSalt,
  sealTo,
  sealingMessage,
  type Brief,
  type Hex,
  type SealingKeys,
} from "@sealcove/core";
import { createApp, type App } from "../src/app.ts";
import { SIWE_STATEMENT } from "../src/auth.ts";
import type { ServerConfig, TokenConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { DEFAULT_LIMITS, type Limits } from "../src/limits.ts";
import { BALLOT, weekOf } from "../src/vote.ts";
import { FakeChain, TEST_WEBHOOK_KEY } from "./fake-chain.ts";

setDefaultTimeout(120_000);

const HOST = "sealcove.test";
const BASE = `http://${HOST}`;
const RELAYER = generatePrivateKey();
const TOKEN = "0x1111111111111111111111111111111111111111" as const;
const DAY = 86_400;
const MIN = 60;
const HOLDER_MIN = 1_000_000;

const token: TokenConfig = {
  address: TOKEN,
  symbol: "SEAL",
  holderMin: HOLDER_MIN,
  firstLookMinutes: 30,
  limitMultiplier: 3,
  balanceCacheSeconds: 300,
};

const config: ServerConfig = {
  chainId: CHAIN_ID,
  rpcUrl: "http://127.0.0.1:8545",
  explorerUrl: "https://explorer.test",
  usdg: { address: USDG.address, name: USDG.name, version: USDG.version, decimals: USDG.decimals },
  escrow: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  arbiter: privateKeyToAccount(generatePrivateKey()).address,
  verifier: null,
  reputation: {
    enabled: true,
    identityRegistry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
    reputationRegistry: "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63",
  },
  publicUrl: "https://sealcove.test",
  allowedHosts: [],
  canonicalHost: null,
  teamTestWallets: [],
  token,
  limits: { ...DEFAULT_LIMITS, tasksPerHourIp: 0, writePerMinuteIp: 0 },
  siteDir: "site",
  appDir: "app",
};

// A Wednesday noon, so a week boundary is a known distance away (Monday 00:00 UTC is 4.5 days ahead).
let now = Date.UTC(2026, 11, 16, 12) / 1000;
const db = openDb(":memory:");
const chain = new FakeChain(config, () => now, RELAYER);
chain.addToken(TOKEN, 18);

const appWith = (over: Partial<ServerConfig> = {}, limits: Partial<Limits> = {}): App =>
  createApp({ webhookKey: TEST_WEBHOOK_KEY, db, chain, config: { ...config, ...over, limits: { ...config.limits, ...limits } }, now: () => now });
const on = appWith();
const off = appWith({ token: null });

interface Actor {
  account: PrivateKeyAccount;
  token: string;
  keys: SealingKeys;
  keySig: Hex;
}

let ipCounter = 0;
async function call(method: string, path: string, o: { as?: Actor; body?: unknown; app?: App } = {}) {
  const headers: Record<string, string> = {};
  if (o.as) headers.authorization = `Bearer ${o.as.token}`;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const res = await (o.app ?? on).fetch(
    new Request(`${BASE}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }),
    `10.2.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`,
  );
  const text = await res.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, json, text };
}

/** A signed-in wallet. `tokens` is its balance in whole tokens (set on the fake chain). */
async function wallet(tokens = 0): Promise<Actor> {
  const account = privateKeyToAccount(generatePrivateKey());
  const { json } = await call("GET", "/api/auth/nonce");
  const message = createSiweMessage({
    domain: HOST,
    address: account.address,
    statement: SIWE_STATEMENT,
    uri: BASE,
    version: "1",
    chainId: CHAIN_ID,
    nonce: json.nonce,
    issuedAt: new Date(now * 1000),
  });
  const res = await call("POST", "/api/auth/verify?token=1", { body: { message, signature: await account.signMessage({ message }) } });
  expect(res.status).toBe(200);
  const keys = deriveSealingKeys(await account.signMessage({ message: sealingMessage(account.address) }), account.address);
  chain.setTokens(TOKEN, account.address, tokens);
  const keySig = await account.signTypedData(keyBindingTypedData(account.address, keys.x25519.pub, keys.pq.publicKey));
  return { account, token: res.json.token, keys, keySig };
}
const holder = () => wallet(2 * HOLDER_MIN);

function brief(amount = "1"): Brief {
  return {
    v: 1,
    summary: "Translate the onboarding guide to German",
    spec: "# Spec\nTranslate it.",
    acceptance: "A markdown file.",
    verifier: { kind: "manual", ref: "" },
    milestones: [{ title: "Part 1", amountUsdg: amount }],
    deadlineHours: 24,
    reviewWindowHours: 24,
    autoRelease: false,
    attachments: [],
    salt: newSalt(),
  };
}
const recipient = (a: Actor) => ({ pub: a.keys.x25519.pub, pqPub: a.keys.pq.publicKey });

async function post(r: Actor, amount = "1", app?: App) {
  const b = brief(amount);
  return call("POST", "/api/tasks", {
    as: r,
    app,
    body: {
      summary: b.summary,
      category: "research",
      milestones: b.milestones.map((m) => ({ amountUsdg: m.amountUsdg })),
      deadlineHours: b.deadlineHours,
      reviewWindowHours: b.reviewWindowHours,
      autoRelease: false,
      commitment: commitmentOf(b),
      requesterKey: r.keys.x25519.pub,
      requesterKeyPq: r.keys.pq.publicKey,
    requesterKeySig: r.keySig,
      box: sealTo(JSON.stringify(b), recipient(r)),
    },
  });
}

const request = (w: Actor, id: string) =>
  call("POST", `/api/tasks/${id}/request`, { as: w, body: { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig, pitch: "I can do this." } });
const listed = async (as?: Actor): Promise<string[]> => (await call("GET", "/api/tasks?view=open", { as })).json.tasks.map((t: any) => t.id);

describe("configuration", () => {
  test("/api/config announces the token, or null without one", async () => {
    expect((await call("GET", "/api/config")).json.token).toEqual({
      address: TOKEN,
      symbol: "SEAL",
      holderMin: HOLDER_MIN,
      firstLookMinutes: 30,
      limitMultiplier: 3,
    });
    expect((await call("GET", "/api/config", { app: off })).json.token).toBeNull();
  });
});

describe("token off: nothing changes", () => {
  test("a task is public at once, the vote paths do not exist, and no token is ever read", async () => {
    const r = await wallet();
    const posted = await post(r, "1", off);
    const id = posted.json.task.id;
    expect(await listed()).not.toContain(id); // the token-on app hides it for anonymous visitors...
    expect((await call("GET", "/api/tasks?view=open", { app: off })).json.tasks.map((t: any) => t.id)).toContain(id);
    expect((await call("GET", `/api/tasks/${id}`, { app: off })).status).toBe(200);
    const w = await wallet();
    expect((await request(w, id)).status).toBe(404);
    const offRequest = await call("POST", `/api/tasks/${id}/request`, {
      as: w,
      app: off,
      body: { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig, pitch: "x" },
    });
    expect(offRequest.status).toBe(200);

    const unknown = await call("GET", "/api/definitely-not-a-route", { app: off });
    for (const [method, as] of [["GET", undefined], ["GET", w], ["POST", w]] as const) {
      const res = await call(method, "/api/vote", { as, app: off, body: method === "POST" ? { choice: BALLOT[0]!.id } : undefined });
      expect(res.status).toBe(404);
      expect(res.text).toBe(unknown.text);
    }
    const reads = chain.tokenReads;
    await call("GET", "/api/tasks?view=open", { as: w, app: off });
    await call("POST", `/api/tasks/${id}/withdraw`, { as: w, app: off });
    expect(chain.tokenReads).toBe(reads);
  });
});

describe("utility I: first look", () => {
  let r: Actor;
  let id: string;
  let published: number;
  beforeAll(async () => {
    r = await wallet();
    published = now;
    id = (await post(r)).json.task.id;
  });

  test("holders see an open task at once; everyone else only after FIRST_LOOK_MINUTES", async () => {
    const h = await holder();
    const n = await wallet(HOLDER_MIN - 1);
    expect(await listed(h)).toContain(id);
    expect(await listed(r)).toContain(id);
    expect(await listed(n)).not.toContain(id);
    expect(await listed()).not.toContain(id);

    // The detail answers exactly as for a task that never existed: nothing about it leaks.
    const missing = await call("GET", "/api/tasks/ffffffffffffffff", { as: n });
    for (const who of [n, undefined]) {
      const hidden = await call("GET", `/api/tasks/${id}`, { as: who });
      expect(hidden.status).toBe(404);
      expect(hidden.text).toBe(missing.text);
    }
    expect((await call("GET", `/api/tasks/${id}`, { as: h })).json.task.summary).toBe("Translate the onboarding guide to German");
    expect((await call("GET", `/api/tasks/${id}`, { as: r })).json.role).toBe("requester");

    // The request flow is gated the same way.
    const refused = await request(n, id);
    expect(refused.status).toBe(404);
    expect(refused.text).toBe(missing.text);
    expect((await request(h, id)).status).toBe(200);

    // The window ends FIRST_LOOK_MINUTES after publication, to the second.
    now = published + 30 * MIN - 1;
    expect(await listed(n)).not.toContain(id);
    now = published + 30 * MIN;
    expect(await listed(n)).toContain(id);
    expect(await listed()).toContain(id);
    expect((await call("GET", `/api/tasks/${id}`)).status).toBe(200);
    expect((await request(n, id)).status).toBe(200);
  });

  test("the parties of a task keep seeing it: an applicant who sold, the approved worker", async () => {
    const req = await wallet();
    const w = await holder();
    const posted = (await post(req)).json.task.id;
    expect((await request(w, posted)).status).toBe(200);
    // The applicant sells everything; once the cached balance expires it is a non-holder, yet its own task stays visible.
    chain.setTokens(TOKEN, w.account.address, 0);
    now += 6 * MIN;
    expect((await call("GET", `/api/tasks/${posted}`, { as: w })).json.role).toBe("applicant");
    expect(await listed(w)).not.toContain(posted);
    const approved = await call("POST", `/api/tasks/${posted}/approve`, {
      as: req,
      body: { worker: w.account.address, box: sealTo(JSON.stringify(brief()), recipient(w)) },
    });
    expect(approved.status).toBe(200);
    expect((await call("GET", `/api/tasks/${posted}`, { as: w })).json.role).toBe("worker");
    expect((await call("GET", "/api/tasks?view=work", { as: w })).json.tasks.map((t: any) => t.id)).toContain(posted);
    expect((await call("GET", "/api/tasks?view=mine", { as: req })).json.tasks.map((t: any) => t.id)).toContain(posted);
  });

  test("aggregate numbers do not depend on the window", async () => {
    const stranger = await wallet();
    const req = await wallet();
    const before = (await call("GET", "/api/stats")).json.tasks.open;
    await post(req);
    now += 31; // the public stats are cached for 30 seconds
    expect((await call("GET", "/api/stats", { as: stranger })).json.tasks.open).toBe(before + 1);
  });
});

describe("holder status: cache and fail-safe", () => {
  test("a balance is read once per cache lifetime; the perk follows the balance after it", async () => {
    const h = await holder();
    const status = async () => (await call("GET", "/api/vote", { as: h })).json.isHolder;
    const before = chain.tokenReads;
    expect(await status()).toBe(true);
    expect(await status()).toBe(true);
    // decimals once, balance once: the second answer came from the cache.
    expect(chain.tokenReads - before).toBeLessThanOrEqual(2);
    const afterFirst = chain.tokenReads;
    chain.setTokens(TOKEN, h.account.address, 0);
    now += 299;
    expect(await status()).toBe(true);
    expect(chain.tokenReads).toBe(afterFirst);
    now += 2;
    expect(await status()).toBe(false);
  });

  test("a balance exactly at the minimum counts; one atomic unit below does not", async () => {
    const edge = await wallet(HOLDER_MIN);
    expect((await call("GET", "/api/vote", { as: edge })).json.isHolder).toBe(true);
    const short = await wallet(0);
    chain.tokens.get(TOKEN)!.balances.set(short.account.address.toLowerCase(), BigInt(HOLDER_MIN) * 10n ** 18n - 1n);
    expect((await call("GET", "/api/vote", { as: short })).json.isHolder).toBe(false);
  });

  test("an unreadable balance grants nothing, is not served stale, and is retried within seconds", async () => {
    const h = await holder();
    const req = await wallet();
    const id = (await post(req)).json.task.id;
    expect(await listed(h)).toContain(id);
    // The cached balance expires and the RPC fails: no perk, and no stale answer.
    now += 301;
    chain.failTokenReads = 100;
    expect(await listed(h)).not.toContain(id);
    expect((await call("GET", `/api/tasks/${id}`, { as: h })).status).toBe(404);
    const vote = await call("POST", "/api/vote", { as: h, body: { choice: BALLOT[0]!.id } });
    expect(vote.status).toBe(503);
    expect((await call("GET", "/api/vote", { as: h })).json.isHolder).toBe(false);
    // The failure is remembered for seconds only: the RPC comes back, so does the perk.
    chain.failTokenReads = 0;
    now += 11;
    expect(await listed(h)).toContain(id);
    expect((await call("POST", "/api/vote", { as: h, body: { choice: BALLOT[0]!.id } })).status).toBe(200);
  });

  test("a token address that is not a contract makes everyone a non-holder", async () => {
    const broken = appWith({ token: { ...token, address: "0x2222222222222222222222222222222222222222" } });
    const h = await holder();
    expect((await call("GET", "/api/vote", { as: h, app: broken })).json.isHolder).toBe(false);
    expect((await call("POST", "/api/vote", { as: h, app: broken, body: { choice: BALLOT[0]!.id } })).status).toBe(503);
  });
});

describe("utility II: the weekly vote", () => {
  test("ballot and week window; one vote per wallet per week, changeable; no weights before the close", async () => {
    // The earlier tests voted in the current week; this one owns the next.
    now = weekOf(now).end + DAY;
    const week = weekOf(now);
    expect(new Date(week.start * 1000).getUTCDay()).toBe(1);
    expect(week.start % DAY).toBe(0);
    expect(week.end - week.start).toBe(7 * DAY);
    expect(week.start).toBeLessThanOrEqual(now);
    expect(week.end).toBeGreaterThan(now);

    const a = await holder();
    const b = await holder();
    const n = await wallet(1);
    const anon = (await call("GET", "/api/vote")).json;
    expect(anon.ballot).toEqual(BALLOT);
    expect(anon.week).toEqual(week);
    expect(anon.voters).toBe(0);
    expect(anon.results.every((r: any) => r.week.end <= week.start)).toBe(true);
    expect("yourVote" in anon || "isHolder" in anon).toBe(false);

    const [first, second] = [BALLOT[0]!.id, BALLOT[1]!.id];
    expect((await call("POST", "/api/vote", { body: { choice: first } })).status).toBe(401);
    expect((await call("POST", "/api/vote", { as: a, body: { choice: "nope" } })).status).toBe(400);
    expect((await call("POST", "/api/vote", { as: a, body: {} })).status).toBe(400);
    const denied = await call("POST", "/api/vote", { as: n, body: { choice: first } });
    expect(denied.status).toBe(403);
    expect(denied.json.error).toContain("SEAL");

    expect((await call("POST", "/api/vote", { as: a, body: { choice: first } })).json).toEqual({ week, yourVote: first });
    expect((await call("POST", "/api/vote", { as: b, body: { choice: first } })).status).toBe(200);
    let seen = (await call("GET", "/api/vote", { as: a })).json;
    expect(seen).toMatchObject({ voters: 2, yourVote: first, isHolder: true });
    // A second vote replaces the first: still one vote per wallet.
    expect((await call("POST", "/api/vote", { as: a, body: { choice: second } })).status).toBe(200);
    seen = (await call("GET", "/api/vote", { as: a })).json;
    expect(seen).toMatchObject({ voters: 2, yourVote: second });
    expect((await call("GET", "/api/vote", { as: n })).json).toMatchObject({ yourVote: null, isHolder: false });
    expect(db.query("SELECT COUNT(*) AS n FROM votes WHERE week = ? AND wallet = ?").get(week.start, a.account.address)).toEqual({ n: 1 });
    // Nothing but a head count while the week is open.
    // (Results of earlier weeks, if any, are closed ones; the current week has no entry in them.)
    expect(seen.results.every((r: any) => r.week.end <= week.start)).toBe(true);
    expect(Object.keys(seen).sort()).toEqual(["ballot", "isHolder", "results", "voters", "week", "yourVote"]);
  });

  test("the first request after the boundary freezes the tally; later balance changes and votes do not touch it", async () => {
    const heavy = await wallet(3_000_000);
    const light = await wallet(1_000_000);
    const dumper = await wallet(5_000_000);
    const week = weekOf(now);
    const [x, y] = [BALLOT[1]!.id, BALLOT[3]!.id];
    for (const [w, choice] of [[heavy, x], [light, y], [dumper, y]] as const) {
      expect((await call("POST", "/api/vote", { as: w, body: { choice } })).status).toBe(200);
    }
    // One voter sells after voting: it weighs what it holds when the week closes.
    chain.setTokens(TOKEN, dumper.account.address, 0);

    now = week.end;
    const [one, two] = await Promise.all([call("GET", "/api/vote"), call("GET", "/api/vote")]);
    expect(one.json).toEqual(two.json);
    const closed = one.json.results[0];
    expect(closed.week).toEqual(week);
    expect(closed.closedAt).toBe(week.end);
    const byChoice = Object.fromEntries(closed.tally.map((t: any) => [t.choice, t]));
    // The previous test left one 2,000,000 holder on x and one on the first entry.
    expect(byChoice[x]).toMatchObject({ voters: 2, weight: "5000000", title: BALLOT[1]!.title });
    expect(byChoice[y]).toMatchObject({ voters: 2, weight: "1000000" });
    // Weight order, heaviest first; ballot entries nobody picked are listed with zero.
    expect(closed.tally[0].choice).toBe(x);
    expect(byChoice[BALLOT[2]!.id]).toMatchObject({ voters: 0, weight: "0" });
    expect(closed.voters).toBe(5); // the two holders of the previous test, plus these three
    expect(closed.totalWeight).toBe("8000000"); // 2 + 2 + 3 + 1 + 0 million
    expect(db.query("SELECT COUNT(*) AS n FROM vote_results WHERE week = ?").get(week.start)).toEqual({ n: 1 });

    // The new week starts empty; balances moving afterwards change nothing about the closed week.
    chain.setTokens(TOKEN, heavy.account.address, 0);
    chain.setTokens(TOKEN, light.account.address, 50_000_000);
    now += 3600; // sessions last a week
    const later = (await call("GET", "/api/vote", { as: heavy })).json;
    expect(later.voters).toBe(0);
    expect(later.yourVote).toBeNull();
    expect(later.results[0]).toEqual(closed);
    // ...and the closed week's rows cannot be rewritten, even by a bug.
    expect(() => db.query("UPDATE votes SET choice = ? WHERE week = ?").run(y, week.start)).toThrow(/closed vote/);
    expect(() => db.query("INSERT INTO votes (week, wallet, choice, created_at, updated_at) VALUES (?, ?, ?, 0, 0)").run(week.start, "0xabc", x)).toThrow(/closed vote/);
    expect(() => db.query("DELETE FROM votes WHERE week = ?").run(week.start)).toThrow(/never deleted/);
    expect(() => db.query("UPDATE vote_results SET tally = '[]' WHERE week = ?").run(week.start)).toThrow(/closed vote/);
    expect(() => db.query("DELETE FROM vote_results WHERE week = ?").run(week.start)).toThrow(/closed vote/);
    // Heavy sold everything, so it can no longer vote in the new week; light still can.
    expect((await call("POST", "/api/vote", { as: heavy, body: { choice: x } })).status).toBe(403);
    expect((await call("POST", "/api/vote", { as: light, body: { choice: x } })).status).toBe(200);
  });

  test("the server timer freezes a finished week with no request, and leaves a running week open", async () => {
    now = weekOf(now).end + DAY;
    const v = await wallet(2_000_000);
    const week = weekOf(now);
    const stored = () => db.query("SELECT closed_at FROM vote_results WHERE week = ?").get(week.start);
    expect((await call("POST", "/api/vote", { as: v, body: { choice: BALLOT[1]!.id } })).status).toBe(200);
    now = week.end - 1;
    await on.closeVotes();
    expect(stored()).toBeNull();
    now = week.end;
    await on.closeVotes();
    expect(stored()).toEqual({ closed_at: week.end });
    // Tokens bought after the boundary do not add weight, although nobody had opened the page yet.
    chain.setTokens(TOKEN, v.account.address, 40_000_000);
    expect((await call("GET", "/api/vote")).json.results[0]).toMatchObject({ week, voters: 1, totalWeight: "2000000" });
  });

  test("a week whose balances cannot be read stays open and is frozen on a later request", async () => {
    // Start a clean week so this test owns every vote of the previous one.
    now = weekOf(now).end + DAY;
    const v = await wallet(2_000_000);
    const week = weekOf(now);
    expect((await call("POST", "/api/vote", { as: v, body: { choice: BALLOT[3]!.id } })).status).toBe(200);
    now = week.end + 1;
    chain.failTokenReads = 1000;
    const down = (await call("GET", "/api/vote")).json;
    expect(down.results.some((r: any) => r.week.start === week.start)).toBe(false);
    chain.failTokenReads = 0;
    // Not retried at once (an outage must not stall every request), but within half a minute.
    now += 31;
    const back = (await call("GET", "/api/vote")).json;
    const frozen = back.results.find((r: any) => r.week.start === week.start);
    expect(frozen.tally[0]).toMatchObject({ choice: BALLOT[3]!.id, voters: 1, weight: "2000000" });
  });

  test("a week without votes leaves no result", async () => {
    now = weekOf(now).end + 3 * DAY;
    const before = (await call("GET", "/api/vote")).json.results.length;
    now += 7 * DAY;
    expect((await call("GET", "/api/vote")).json.results.length).toBe(before);
  });
});

describe("utility III: holder limits", () => {
  test("per-wallet write limits are multiplied for holders and only for them", async () => {
    const tight = appWith({}, { writePerMinuteWallet: 2, tasksPerDayWallet: 1, requestsPerDayWallet: 1 });
    const h = await holder();
    const n = await wallet();
    const writes = async (w: Actor): Promise<number[]> => {
      const out: number[] = [];
      for (let i = 0; i < 8; i++) out.push((await call("POST", "/api/tasks/aaaaaaaaaaaaaaaa/withdraw", { as: w, app: tight })).status);
      return out;
    };
    expect(await writes(n)).toEqual([404, 404, 429, 429, 429, 429, 429, 429]);
    expect(await writes(h)).toEqual([404, 404, 404, 404, 404, 404, 429, 429]);

    // Tasks per day: 1 for others, 3 for holders (one extra spacing minute keeps the per-minute limit out of the way).
    const h2 = await holder();
    const n2 = await wallet();
    const posts = async (w: Actor): Promise<number[]> => {
      const out: number[] = [];
      for (let i = 0; i < 4; i++) {
        now += MIN;
        out.push((await post(w, "1", tight)).status);
      }
      return out;
    };
    expect(await posts(n2)).toEqual([200, 429, 429, 429]);
    expect(await posts(h2)).toEqual([200, 200, 200, 429]);

    // Requests per day: the same factor.
    const owner = await wallet();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await post(owner)).json.task.id);
    now += 30 * MIN;
    const h3 = await holder();
    const n3 = await wallet();
    const asks = async (w: Actor) => {
      const out: number[] = [];
      for (const id of ids) {
        now += MIN;
        out.push((await call("POST", `/api/tasks/${id}/request`, { as: w, app: tight, body: { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig, pitch: "x" } })).status);
      }
      return out;
    };
    expect(await asks(n3)).toEqual([200, 429, 429, 429]);
    expect(await asks(h3)).toEqual([200, 200, 200, 429]);
  });

  test("the 50 USDG cap and the other task rules are the same for holders", async () => {
    const h = await holder();
    const tooBig = await post(h, "50.000001");
    expect(tooBig.status).toBe(400);
    expect(tooBig.json.error).toContain("pilot cap");
    expect((await post(h, "50")).status).toBe(200);
  });
});
