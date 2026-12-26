import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { toHex } from "viem";
import { createSiweMessage } from "viem/siwe";
import { CHAIN_ID, USDG, type Hex } from "@sealcove/core";
import { createApp } from "../src/app.ts";
import { SIWE_STATEMENT } from "../src/auth.ts";
import type { ServerConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { DEFAULT_LIMITS } from "../src/limits.ts";
import { FakeChain, TEST_WEBHOOK_KEY } from "./fake-chain.ts";

setDefaultTimeout(60_000);

const anvil = (i: number): Hex => toHex(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey!);
const HOST = "sealcove.test";
const BASE = `http://${HOST}`;
const BOT_KEY = `${4242}:fake-bot-key-for-tests`;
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
  teamTestWallets: [],
  token: null,
  limits: { ...DEFAULT_LIMITS },
  siteDir: "site",
  appDir: "app",
  telegramBotToken: BOT_KEY,
};

interface Message {
  chat_id: number;
  text: string;
  parse_mode?: string;
  link_preview_options?: { is_disabled: boolean };
}

/** The Bot API as far as the server uses it. `mode` breaks it: unreachable (errors carry the URL, token included) or hanging. */
function fakeTelegram() {
  const fake = {
    sent: [] as Message[],
    updates: [] as { update_id: number; message: { chat: { id: number; type: string }; text: string } }[],
    blocked: new Set<number>(),
    calls: 0,
    mode: "up" as "up" | "down" | "hang",
    say(chat: number, text: string, type = "private") {
      fake.updates.push({ update_id: fake.updates.length + 1, message: { chat: { id: chat, type }, text } });
    },
    async fetch(url: string, init: RequestInit): Promise<Response> {
      fake.calls++;
      const method = url.slice(url.lastIndexOf("/") + 1);
      const params = JSON.parse(init.body as string);
      if (fake.mode === "down") throw new Error(`Unable to connect to ${url}`);
      if (fake.mode === "hang") {
        const { promise, reject } = Promise.withResolvers<Response>();
        init.signal!.addEventListener("abort", () => reject(new Error(`aborted ${url}`)));
        return promise;
      }
      if (method === "getMe") return Response.json({ ok: true, result: { username: "sealcove_test_bot" } });
      if (method === "getUpdates") return Response.json({ ok: true, result: fake.updates.filter((u) => u.update_id >= params.offset) });
      if (fake.blocked.has(params.chat_id)) return Response.json({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }, { status: 403 });
      fake.sent.push(params);
      return Response.json({ ok: true, result: {} });
    },
    /** Texts a chat received, the bot's answers to commands left out. */
    alerts: (chat: number) => fake.sent.filter((m) => m.chat_id === chat && m.text.includes("\nTask: ")).map((m) => m.text),
  };
  return fake;
}

function setup(cfg: ServerConfig = config) {
  const clock = { now: 1_800_000_000 };
  const db = openDb(":memory:");
  const telegram = fakeTelegram();
  const hooks: string[] = [];
  const chain = new FakeChain(cfg, () => clock.now, anvil(9), anvil(7));
  const app = createApp({
    webhookKey: TEST_WEBHOOK_KEY,
    db,
    chain,
    config: cfg,
    now: () => clock.now,
    webhookSender: async (_url, body) => {
      hooks.push(JSON.parse(body).type);
      return { status: 200 };
    },
    webhookResolver: async () => ["93.184.216.34"],
    telegramFetch: telegram.fetch,
  });

  let ip = 0;
  async function call(method: string, path: string, token?: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await app.fetch(new Request(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), `10.3.0.${ip++ & 255}`);
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function login(account: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey())) {
    const { json } = await call("GET", "/api/auth/nonce");
    const message = createSiweMessage({ domain: HOST, address: account.address, statement: SIWE_STATEMENT, uri: BASE, version: "1", chainId: CHAIN_ID, nonce: String(json.nonce), issuedAt: new Date(clock.now * 1000) });
    const res = await call("POST", "/api/auth/verify?token=1", undefined, { message, signature: await account.signMessage({ message }) });
    expect(res.status).toBe(200);
    return { address: account.address as string, token: String(res.json.token) };
  }

  async function code(token: string): Promise<string> {
    const { status, json } = await call("POST", "/api/telegram/link", token, {});
    expect(status).toBe(200);
    expect(json.expiresAt).toBe(clock.now + 600);
    const url = new URL(String(json.url));
    expect(`${url.origin}${url.pathname}`).toBe("https://t.me/sealcove_test_bot");
    return url.searchParams.get("start")!;
  }

  /** A signed-in wallet with `chat` linked through the bot. */
  async function linked(chat: number) {
    const who = await login();
    telegram.say(chat, `/start ${await code(who.token)}`);
    await app.pollTelegram();
    return who;
  }

  const isLinked = async (token: string): Promise<boolean> => (await call("GET", "/api/telegram", token)).json.linked === true;

  /** One notification pass, including what it starts in the background. */
  async function pass() {
    await app.notify();
    await app.idle();
  }

  /** A task of `requester` with one locked milestone of 0.5 USDG, then delivered with a review window. */
  function delivered(id: string, requester: string, windowSeconds = 86400, summary = "Compare carrier rates") {
    const worker = privateKeyToAccount(generatePrivateKey()).address;
    db.query(
      `INSERT INTO tasks (id, state, category, summary, requester, requester_key, bounty_atomic, deadline_hours, review_window_hours, auto_release, commitment, terms_hash, created_at, updated_at)
       VALUES (?1, 'open', 'research', ?2, ?3, 'sealed-requester-key', 500000, 24, 24, 0, 'sealed-commitment', 'sealed-terms', ?4, ?4)`,
    ).run(id, summary, requester, clock.now);
    db.query("UPDATE tasks SET worker = ?2, worker_key = 'sealed-worker-key', approved_at = ?3 WHERE id = ?1").run(id, worker, clock.now - 1);
    db.query("INSERT INTO milestones (task_id, idx, amount_atomic) VALUES (?1, 0, 500000)").run(id);
    db.query("UPDATE milestones SET status='locked', agreement_id=?2, locked_at=?3, lock_tx=?4 WHERE task_id=?1").run(id, "0x" + id.padEnd(64, "a"), clock.now, "0x" + "1".repeat(64));
    db.query("UPDATE milestones SET status='delivered', receipt_hash=?2, delivered_at=?3, review_ends_at=?4, deliveries=1, deliver_tx=?5 WHERE task_id=?1").run(
      id,
      "0x" + "22".repeat(32),
      clock.now,
      clock.now + windowSeconds,
      "0x" + "3".repeat(64),
    );
    return worker;
  }

  return { clock, db, app, telegram, hooks, call, login, code, linked, isLinked, pass, delivered };
}

describe("new tasks", () => {
  test("a subscriber without a wallet hears of each new open task once, until it turns them off or blocks the bot", async () => {
    const s = setup();
    const requester = (await s.login()).address;
    const post = (name: string, summary: string) => {
      const id = name.padEnd(16, "0");
      s.db.query(
        `INSERT INTO tasks (id, state, category, summary, requester, requester_key, bounty_atomic, deadline_hours, review_window_hours, auto_release, commitment, terms_hash, created_at, updated_at)
         VALUES (?1, 'open', 'research', ?2, ?3, 'sealed-requester-key', 500000, 24, 24, 0, 'sealed-commitment', 'sealed-terms', ?4, ?4)`,
      ).run(id, summary, requester, s.clock.now);
      s.db.query("INSERT INTO milestones (task_id, idx, amount_atomic) VALUES (?1, 0, 500000)").run(id);
    };
    const news = (chat: number) => s.telegram.sent.filter((m) => m.chat_id === chat && m.text.includes("USDG ·")).map((m) => m.text);
    const say = async (chat: number, text: string) => {
      s.telegram.say(chat, text);
      await s.app.pollTelegram();
    };

    post("before", "Already on the board");
    s.clock.now += 10;
    await say(7, "/newtasks");
    await say(8, "/start newtasks"); // the link on the site
    expect(s.telegram.sent.at(-1)!.text).toContain("Open right now: 1.");

    s.clock.now += 10;
    await s.pass();
    expect([...news(7), ...news(8)]).toEqual([]); // no backlog

    post("first", "Translate a page");
    await s.pass();
    await s.pass();
    expect(news(7)).toHaveLength(1);
    expect(news(7)[0]).toContain("0.5 USDG · research\nTranslate a page\n");
    expect(news(8)).toHaveLength(1);

    await say(7, "/newtasks off");
    s.telegram.blocked.add(8);
    s.clock.now += 10;
    post("second", "Count the words");
    post("third", "Check the links");
    await s.pass();
    expect([news(7).length, news(8).length]).toEqual([1, 1]);
    expect(s.db.query("SELECT COUNT(*) AS n FROM telegram_feed").get()).toEqual({ n: 0 });
  });
});

describe("without TELEGRAM_BOT_TOKEN", () => {
  test("the routes answer 404, the config says so and Telegram is never called", async () => {
    const s = setup({ ...config, telegramBotToken: null });
    const who = await s.login();
    expect((await s.call("GET", "/api/config")).json.telegram).toBe(false);
    for (const [method, path] of [["GET", "/api/telegram"], ["POST", "/api/telegram/link"], ["POST", "/api/telegram/unlink"]] as const) {
      expect((await s.call(method, path, who.token, method === "POST" ? {} : undefined)).status).toBe(404);
    }
    s.app.startTelegram();
    expect(await s.app.pollTelegram()).toBe(false);
    await s.pass();
    expect(s.telegram.calls).toBe(0);
  });
});

describe("linking", () => {
  test("a code links the chat once; a used, expired, replaced or unknown code is refused", async () => {
    const s = setup();
    expect((await s.call("GET", "/api/config")).json.telegram).toBe(true);
    expect((await s.call("POST", "/api/telegram/link", undefined, {})).status).toBe(401);
    const a = await s.login();
    const b = await s.login();
    expect(await s.isLinked(a.token)).toBe(false);

    const good = await s.code(a.token);
    s.telegram.say(100, `/start ${good}`, "group"); // only a private chat links, and a group gets no answer
    await s.app.pollTelegram();
    expect([s.telegram.sent.length, await s.isLinked(a.token)]).toEqual([0, false]);
    s.telegram.say(101, `/start ${good}`);
    await s.app.pollTelegram();
    expect(await s.isLinked(a.token)).toBe(true);
    expect(s.telegram.sent.at(-1)).toMatchObject({ chat_id: 101, text: expect.stringContaining("Connected to wallet 0x") });

    const replaced = await s.code(b.token);
    const stale = await s.code(b.token); // a second code replaces the first
    s.clock.now += 600;
    for (const refused of [good, replaced, stale, "nothing-like-a-code"]) {
      s.telegram.say(102, `/start ${refused}`);
      await s.app.pollTelegram();
      expect(s.telegram.sent.at(-1)).toMatchObject({ chat_id: 102, text: expect.stringContaining("expired or was already used") });
    }
    expect(await s.isLinked(b.token)).toBe(false);

    s.telegram.say(102, "hello");
    await s.app.pollTelegram();
    expect(s.telegram.sent.at(-1)!.text).toContain("/stop");
  });
});

describe("alerts", () => {
  test("a delivery and an ending review window each reach the requester's chat once, and nobody else", async () => {
    const s = setup();
    const requester = await s.linked(1);
    await s.linked(2); // a wallet with nothing to do with the task
    s.clock.now += 10;
    s.delivered("t000000000000001", requester.address, 86400, "Compare rates\nPaid: *yes* <b>now</b>");

    await s.pass();
    await s.pass();
    expect(s.telegram.alerts(1)).toEqual([
      "A delivery arrived for your task.\nTask: Compare rates Paid: *yes* <b>now</b>\nMilestone 1 · 0.5 USDG\nTime left: 1 d 0 h\nhttps://sealcove.test/app/#/task/t000000000000001",
    ]);

    s.clock.now += 86400 - 6 * 3600;
    await s.pass();
    s.clock.now += 60;
    await s.pass();
    expect(s.telegram.alerts(1)).toHaveLength(2);
    expect(s.telegram.alerts(1)[1]).toContain("Release or dispute now");
    expect(s.telegram.alerts(1)[1]).toContain("Time left: 6 h 0 min");
    expect(s.telegram.alerts(2)).toEqual([]);
    for (const m of s.telegram.sent) {
      expect(m.parse_mode).toBeUndefined();
      expect(m.link_preview_options).toEqual({ is_disabled: true });
      expect(m.text).not.toContain("sealed-");
    }
  });

  test("removing a webhook does not send a Telegram reminder again", async () => {
    const s = setup();
    const requester = await s.linked(1);
    expect((await s.call("POST", "/api/webhook", requester.token, { url: "https://hooks.example.com/h" })).status).toBe(200);
    s.clock.now += 10;
    s.delivered("t000000000000002", requester.address, 3600);
    s.clock.now += 3000;
    await s.pass();
    expect(s.telegram.alerts(1)).toHaveLength(2); // delivered and review ending
    expect(s.hooks.sort()).toEqual(["milestone.delivered", "milestone.review_ending"]);
    expect((await s.call("POST", "/api/webhook/delete", requester.token, {})).status).toBe(200);
    await s.pass();
    await s.pass();
    expect(s.telegram.alerts(1)).toHaveLength(2);
  });

  test("relinking moves the alerts to the new chat", async () => {
    const s = setup();
    const requester = await s.linked(1);
    s.telegram.say(2, `/start ${await s.code(requester.token)}`);
    await s.app.pollTelegram();
    s.clock.now += 10;
    s.delivered("t000000000000003", requester.address);
    await s.pass();
    expect([s.telegram.alerts(1).length, s.telegram.alerts(2).length]).toEqual([0, 1]);
  });

  test("/stop, the unlink route and a blocked bot each disconnect", async () => {
    const s = setup();
    const stopped = await s.linked(1);
    const removed = await s.linked(2);
    const blocked = await s.linked(3);
    s.telegram.say(1, "/stop");
    await s.app.pollTelegram();
    expect((await s.call("POST", "/api/telegram/unlink", removed.token, {})).json).toEqual({ ok: true, removed: true });
    s.telegram.blocked.add(3);
    s.clock.now += 10;
    s.delivered("t000000000000004", stopped.address);
    s.delivered("t000000000000005", removed.address);
    s.delivered("t000000000000006", blocked.address);
    await s.pass();
    expect([1, 2, 3].flatMap(s.telegram.alerts)).toEqual([]);
    for (const who of [stopped, removed, blocked]) expect(await s.isLinked(who.token)).toBe(false);
  });
});

describe("when Telegram fails", () => {
  test("a hanging Telegram holds up neither the pass nor webhooks, and shutdown cuts it off", async () => {
    const s = setup();
    const requester = await s.linked(1);
    expect((await s.call("POST", "/api/webhook", requester.token, { url: "https://hooks.example.com/h" })).status).toBe(200);
    s.clock.now += 10;
    s.delivered("t000000000000007", requester.address);
    s.telegram.mode = "hang";
    await s.app.notify();
    expect(s.hooks).toEqual(["milestone.delivered"]);
    expect(await s.app.drain(3000)).toBe(true);
    expect(s.db.query("SELECT tg_attempts, tg_done_at FROM notify_events WHERE telegram = 1 AND type = 'milestone.delivered'").get()).toEqual({ tg_attempts: 0, tg_done_at: null });
  });

  test("a message is retried after an outage, a reminder that no longer holds is dropped, and the token is never logged", async () => {
    const s = setup();
    const requester = await s.linked(1);
    s.clock.now += 10;
    s.delivered("t000000000000008", requester.address, 3600);
    s.clock.now += 3000; // the review window is ending
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      s.telegram.mode = "down";
      await s.pass();
      await s.pass(); // the second row has its own attempt
      expect((await s.call("POST", "/api/telegram/link", requester.token, {})).status).toBe(200); // the bot's name is already known
      expect(await s.app.pollTelegram()).toBe(false);
      const text = logged.mock.calls.flat().join("\n");
      expect(text).toContain("sendMessage failed");
      expect(text).toContain("getUpdates failed");
      expect(text).not.toContain(BOT_KEY);
    } finally {
      logged.mockRestore();
    }
    s.db.query("UPDATE milestones SET status='released', released_at=?2, paid_atomic=500000 WHERE task_id=?1").run("t000000000000008", s.clock.now);
    s.telegram.mode = "up";
    s.clock.now += 61;
    await s.pass();
    await s.pass();
    expect(s.telegram.alerts(1)).toHaveLength(1);
    expect(s.telegram.alerts(1)[0]).toStartWith("A delivery arrived");
  });

  test("the polling loop logs failures without the token and stops at shutdown", async () => {
    const s = setup();
    s.telegram.mode = "down";
    const first = Promise.withResolvers<void>();
    const logged = spyOn(console, "error").mockImplementation(() => first.resolve());
    try {
      s.app.startTelegram();
      await first.promise;
      expect(await s.app.drain(3000)).toBe(true); // well inside the loop's backoff: the abort ends the pause
      expect(logged.mock.calls.flat().join("\n")).not.toContain(BOT_KEY);
    } finally {
      logged.mockRestore();
    }
  });
});
