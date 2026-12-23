import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { toHex } from "viem";
import { createSiweMessage } from "viem/siwe";
import { CHAIN_ID, USDG, type Hex, type WebhookEvent } from "@sealcove/core";
import { createApp, type App } from "../src/app.ts";
import { SIWE_STATEMENT } from "../src/auth.ts";
import type { ServerConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { DEFAULT_LIMITS } from "../src/limits.ts";
import type { Deps } from "../src/model.ts";
import { deliverDue, queueEvents, type Sender } from "../src/notify.ts";
import { FakeChain, TEST_WEBHOOK_KEY } from "./fake-chain.ts";

setDefaultTimeout(60_000);

const anvil = (i: number): Hex => toHex(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey!);
const KEYS = { arbiter: anvil(6), verifier: anvil(7), relayer: anvil(9) } as const;
const HOST = "sealcove.test";
const BASE = `http://${HOST}`;
const config: ServerConfig = {
  chainId: CHAIN_ID,
  rpcUrl: "http://127.0.0.1:8545",
  explorerUrl: "https://explorer.test",
  usdg: { address: USDG.address, name: USDG.name, version: USDG.version, decimals: USDG.decimals },
  escrow: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  arbiter: privateKeyToAccount(KEYS.arbiter).address,
  verifier: privateKeyToAccount(KEYS.verifier).address,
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

let now = 1_800_000_000;
const sent: { url: string; body: string }[] = [];
const sender: Sender = async (url, body) => {
  sent.push({ url, body });
  return { status: 200 };
};
const resolver = async () => ["93.184.216.34"];

const db = openDb(":memory:");
const chain = new FakeChain(config, () => now, KEYS.relayer, KEYS.verifier);
const app: App = createApp({ webhookKey: TEST_WEBHOOK_KEY, db, chain, config, now: () => now, webhookSender: sender, webhookResolver: resolver });
const d = { db, config, now: () => now, webhookKey: TEST_WEBHOOK_KEY } as unknown as Deps;

/** The fields of the JSON answers these tests read. */
interface Reply {
  token: string;
  nonce: string;
  events: WebhookEvent[];
  next: string;
  deliveries: { type: string }[];
  nextBefore: number | null;
  webhooks: Record<string, number | null>;
}

let ip = 0;
async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(new Request(`${BASE}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }), `10.3.${(ip >> 8) & 255}.${ip++ & 255}`);
  const text = await res.text();
  const json: Reply = JSON.parse(text || "{}");
  return { status: res.status, json, headers: res.headers };
}

async function login(account: PrivateKeyAccount): Promise<string> {
  const { json } = await call("GET", "/api/auth/nonce");
  const message = createSiweMessage({ domain: HOST, address: account.address, statement: SIWE_STATEMENT, uri: BASE, version: "1", chainId: CHAIN_ID, nonce: json.nonce, issuedAt: new Date(now * 1000) });
  const res = await call("POST", "/api/auth/verify?token=1", { body: { message, signature: await account.signMessage({ message }) } });
  expect(res.status).toBe(200);
  return res.json.token;
}

const wallet = () => privateKeyToAccount(generatePrivateKey());
const KEY_FIELDS = { requester_key: "k", commitment: "c", terms_hash: "t" };
let taskNo = 0;
/** A task whose worker was approved now and whose milestone is locked now: two events for the worker. */
function lockedTask(requester: string, worker: string): string {
  const id = `f${String(++taskNo).padStart(15, "0")}`;
  db.query(
    `INSERT INTO tasks (id, state, category, summary, requester, requester_key, bounty_atomic, deadline_hours, review_window_hours, auto_release, commitment, terms_hash, created_at, updated_at)
     VALUES (?1, 'open', 'research', 'Compare carrier rates', ?2, ?3, 500000, 24, 24, 0, ?4, ?5, ?6, ?6)`,
  ).run(id, requester, KEY_FIELDS.requester_key, KEY_FIELDS.commitment, KEY_FIELDS.terms_hash, now);
  db.query("UPDATE tasks SET worker = ?2, worker_key = 'wk', approved_at = ?3 WHERE id = ?1").run(id, worker, now);
  db.query("INSERT INTO milestones (task_id, idx, amount_atomic) VALUES (?1, 0, 500000)").run(id);
  db.query("UPDATE milestones SET status='locked', agreement_id=?2, locked_at=?3, lock_tx=?4 WHERE task_id=?1").run(id, "0x" + id.padEnd(64, "a"), now, "0x" + "1".repeat(64));
  return id;
}
const feed = (token: string, query = "") => call("GET", `/api/events${query}`, { token });
const rowsOf = (address: string) => db.query<{ type: string; webhook: number }, [string]>("SELECT type, webhook FROM notify_events WHERE address = ? ORDER BY id").all(address);

describe("event feed", () => {
  test("needs sign-in; refuses a bad cursor, limit or wait", async () => {
    expect((await call("GET", "/api/events")).status).toBe(401);
    const token = await login(wallet());
    for (const q of ["?after=abc", "?after=-1", "?after=", "?after=1.5", "?limit=0", "?limit=101", "?limit=x", "?wait=26", "?wait=-1", "?wait=1.5", "?wait="]) {
      expect((await feed(token, q)).status, q).toBe(400);
    }
    expect((await feed(token, "?after=0&limit=100&wait=0")).status).toBe(200);
  });

  test("a wallet with no webhook gets its events, in the webhook payload shape, once", async () => {
    const worker = wallet();
    const token = await login(worker);
    expect<unknown>((await feed(token)).json).toEqual({ events: [], next: "0" }); // starts the feed
    now += 10;
    lockedTask(wallet().address, worker.address);
    expect(queueEvents(d)).toBe(2);

    const page = (await feed(token)).json;
    expect(page.events.map((e) => e.type)).toEqual(["task.approved", "milestone.locked"]);
    expect(page.next).toBe(page.events[1]!.id.replace("evt_", ""));
    expect(page.events[1]).toMatchObject({ apiVersion: 1, taskId: `f${"1".padStart(15, "0")}`, milestone: 0, task: { summary: "Compare carrier rates", state: "open" }, milestoneStatus: { status: "locked", amountAtomic: "500000", txHash: "0x" + "1".repeat(64) } });
    for (const bad of ["requester_key", "commitment", "terms_hash", "worker_key"]) expect(JSON.stringify(page)).not.toContain(bad);
    expect<unknown>((await feed(token, `?after=${page.next}`)).json).toEqual({ events: [], next: page.next });
  });

  test("events from before the first call are not back-filled", async () => {
    const worker = wallet();
    lockedTask(wallet().address, worker.address);
    now += 10;
    queueEvents(d);
    const token = await login(worker);
    expect((await feed(token)).json.events).toEqual([]);
    now += 10;
    lockedTask(wallet().address, worker.address);
    queueEvents(d);
    expect((await feed(token)).json.events).toHaveLength(2);
  });

  test("pages by cursor: no duplicates, no gaps, an empty page keeps the cursor", async () => {
    const worker = wallet();
    const token = await login(worker);
    await feed(token);
    now += 10;
    for (let i = 0; i < 3; i++) lockedTask(wallet().address, worker.address); // 6 events
    queueEvents(d);
    const seen: string[] = [];
    let after = "0";
    for (let i = 0; i < 3; i++) {
      const r = (await feed(token, `?after=${after}&limit=2`)).json;
      expect(r.events).toHaveLength(2);
      expect(Number(r.next)).toBeGreaterThan(Number(after));
      seen.push(...r.events.map((e) => e.id));
      after = r.next;
    }
    expect(new Set(seen).size).toBe(6);
    expect([...seen].sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))).toEqual(seen); // ascending
    expect<unknown>((await feed(token, `?after=${after}&limit=2`)).json).toEqual({ events: [], next: after });
    // a later event shows up exactly once, after the old cursor
    now += 5;
    lockedTask(wallet().address, worker.address);
    queueEvents(d);
    const more = (await feed(token, `?after=${after}`)).json;
    expect(more.events).toHaveLength(2);
    expect(seen).not.toContain(more.events[0]!.id);
    // default page size covers everything from the start, in one list
    expect((await feed(token)).json.events).toHaveLength(8);
  });

  test("wait returns as soon as an event exists, and times out empty on the old cursor", async () => {
    const worker = wallet();
    const token = await login(worker);
    const start = (await feed(token)).json.next;
    const t0 = Date.now();
    const held = feed(token, `?after=${start}&wait=10`);
    await Bun.sleep(300); // a real delay: the wait loop reads the wall clock, so the event must arrive while it is holding
    now += 10;
    lockedTask(wallet().address, worker.address);
    queueEvents(d);
    const r = await held;
    expect(r.json.events.map((e) => e.type)).toEqual(["task.approved", "milestone.locked"]);
    expect(Date.now() - t0).toBeLessThan(5000); // well before the 10 s deadline

    const t1 = Date.now();
    const empty = await feed(token, `?after=${r.json.next}&wait=1`);
    expect<unknown>(empty.json).toEqual({ events: [], next: r.json.next });
    expect(Date.now() - t1).toBeGreaterThanOrEqual(900);
  });

  test("a wallet holds at most two waiting requests at once", async () => {
    const worker = wallet();
    const token = await login(worker);
    await feed(token);
    const a = feed(token, "?wait=5");
    const b = feed(token, "?wait=5");
    await Bun.sleep(150);
    const third = await feed(token, "?wait=5"); // real wall-clock wait inside the server, see above
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).not.toBeNull();
    expect((await feed(token)).status).toBe(200); // a plain poll is not a held request
    now += 10;
    lockedTask(wallet().address, worker.address);
    queueEvents(d);
    expect((await a).json.events).toHaveLength(2);
    expect((await b).json.events).toHaveLength(2);
    expect((await feed(token, "?wait=1")).status).toBe(200); // the slots are free again
  });

  test("feed-only rows are never sent, logged, redelivered or counted as webhook events", async () => {
    const worker = wallet();
    const token = await login(worker);
    await feed(token);
    now += 10;
    lockedTask(wallet().address, worker.address);
    queueEvents(d);
    expect(rowsOf(worker.address)).toEqual([{ type: "task.approved", webhook: 0 }, { type: "milestone.locked", webhook: 0 }]);

    now += 600; // long overdue, if the sender saw them
    sent.length = 0;
    expect(await deliverDue(d, sender)).toBe(0);
    expect(sent).toEqual([]);
    expect<unknown>((await call("GET", "/api/webhook/deliveries", { token })).json).toEqual({ deliveries: [], nextBefore: null });
    const id = (await feed(token)).json.events[0]!.id;
    expect((await call("POST", "/api/webhook/redeliver", { token, body: { id } })).status).toBe(404);
    const m = (await call("GET", "/api/metrics")).json.webhooks;
    expect(m).toMatchObject({ pending: 0, overdue: 0, oldestDueSeconds: null });
    const text = await (await app.fetch(new Request(`${BASE}/metrics`))).text();
    expect(text).toContain('sealcove_webhook_events{state="pending"} 0');
    expect(text).toContain('sealcove_webhook_events{state="overdue"} 0');
  });

  test("a webhook wallet is unchanged, and the feed shows its rows plus the events its webhook did not choose", async () => {
    const worker = wallet();
    const token = await login(worker);
    const reg = await call("POST", "/api/webhook", { token, body: { url: "https://feed-wh.example.com/h", events: ["milestone.locked"] } });
    expect(reg.status).toBe(200);
    now += 10;
    lockedTask(wallet().address, worker.address);
    queueEvents(d);
    // without the feed: only the chosen event is queued
    expect(rowsOf(worker.address)).toEqual([{ type: "milestone.locked", webhook: 1 }]);

    now += 10;
    await feed(token); // joins the feed now
    now += 10;
    lockedTask(wallet().address, worker.address);
    queueEvents(d);
    expect(rowsOf(worker.address)).toEqual([
      { type: "milestone.locked", webhook: 1 },
      { type: "task.approved", webhook: 0 }, // not chosen for the webhook: feed only
      { type: "milestone.locked", webhook: 1 }, // wanted by both: one row, the webhook sends it
    ]);
    expect(queueEvents(d)).toBe(0); // idempotent

    sent.length = 0;
    await deliverDue(d, sender);
    const mine = sent.filter((s) => s.url.includes("feed-wh.example.com"));
    expect(mine.map((s) => JSON.parse(s.body).type)).toEqual(["milestone.locked", "milestone.locked"]);
    const log = (await call("GET", "/api/webhook/deliveries", { token })).json.deliveries;
    expect(log.map((x) => x.type)).toEqual(["milestone.locked", "milestone.locked"]);

    // the feed carries all three, and a delivered row has the exact body the webhook sent
    const events = (await feed(token)).json.events;
    expect(events.map((e) => e.type)).toEqual(["milestone.locked", "task.approved", "milestone.locked"]);
    expect(mine.map((s) => s.body)).toContain(JSON.stringify(events[2]));
  });

  test("when the webhook wants a row the feed queued first, the webhook gets it too", async () => {
    const worker = wallet();
    const token = await login(worker);
    await feed(token);
    now += 10;
    lockedTask(wallet().address, worker.address);
    queueEvents(d);
    expect(rowsOf(worker.address).every((r) => r.webhook === 0)).toBe(true);
    // registering a webhook (starts at `now`) does not make the old rows deliverable
    now += 10;
    expect((await call("POST", "/api/webhook", { token, body: { url: "https://feed-late.example.com/h" } })).status).toBe(200);
    queueEvents(d);
    sent.length = 0;
    await deliverDue(d, sender);
    expect(sent.filter((s) => s.url.includes("feed-late.example.com"))).toEqual([]);
    expect((await feed(token)).json.events).toHaveLength(2); // the feed kept them
    // but a new event is shared
    now += 10;
    lockedTask(wallet().address, worker.address);
    queueEvents(d);
    expect(rowsOf(worker.address).slice(2)).toEqual([{ type: "task.approved", webhook: 1 }, { type: "milestone.locked", webhook: 1 }]);
    await deliverDue(d, sender);
    expect(sent.filter((s) => s.url.includes("feed-late.example.com"))).toHaveLength(2);
    expect((await feed(token)).json.events).toHaveLength(4);
  });

  test("a reminder the feed queued first is handed to a webhook registered later, and sent once", async () => {
    const requester = wallet();
    const token = await login(requester);
    await feed(token);
    now += 10;
    const id = lockedTask(requester.address, wallet().address);
    db.query("UPDATE milestones SET status='delivered', receipt_hash=?2, delivered_at=?3, review_ends_at=?4, deliveries=1 WHERE task_id=?1").run(id, "0x" + "22".repeat(32), now, now + 3600);
    now += 2800; // inside the reminder lead of a one hour window
    queueEvents(d);
    expect(rowsOf(requester.address).filter((r) => r.type === "milestone.review_ending")).toEqual([{ type: "milestone.review_ending", webhook: 0 }]);
    expect((await call("POST", "/api/webhook", { token, body: { url: "https://promote.example.com/h" } })).status).toBe(200);
    queueEvents(d);
    expect(rowsOf(requester.address).filter((r) => r.type === "milestone.review_ending")).toEqual([{ type: "milestone.review_ending", webhook: 1 }]);
    sent.length = 0;
    await deliverDue(d, sender);
    await deliverDue(d, sender);
    expect(sent.filter((s) => s.url.includes("promote.example.com")).map((s) => JSON.parse(s.body).type)).toEqual(["milestone.review_ending"]);
  });

  test("removing the webhook keeps what the feed holds; a wallet without a feed loses its rows", async () => {
    const both = wallet();
    const only = wallet();
    const tBoth = await login(both);
    const tOnly = await login(only);
    for (const [a, t] of [[both, tBoth], [only, tOnly]] as const) expect((await call("POST", "/api/webhook", { token: t, body: { url: `https://rm-${a.address.slice(2, 8)}.example.com/h` } })).status).toBe(200);
    await feed(tBoth);
    now += 10;
    lockedTask(wallet().address, both.address);
    lockedTask(wallet().address, only.address);
    queueEvents(d);
    await call("POST", "/api/webhook/delete", { token: tBoth, body: {} });
    await call("POST", "/api/webhook/delete", { token: tOnly, body: {} });
    expect((await feed(tBoth)).json.events).toHaveLength(2);
    expect(rowsOf(only.address)).toEqual([]);
  });

  test("a feed idle for 30 days is dropped with its rows; an active one keeps recent rows", async () => {
    const idle = wallet();
    const active = wallet();
    const tIdle = await login(idle);
    const tActive = await login(active);
    await feed(tIdle);
    await feed(tActive);
    now += 10;
    lockedTask(wallet().address, idle.address);
    lockedTask(wallet().address, active.address);
    queueEvents(d);
    expect(rowsOf(idle.address)).toHaveLength(2);

    now += 29 * 86400;
    await feed(await login(active)); // reading keeps a feed alive (the old session has expired by now)
    queueEvents(d);
    expect(db.query("SELECT 1 FROM event_feeds WHERE address = ?").get(idle.address)).not.toBeNull();
    now += 2 * 86400;
    queueEvents(d);
    expect(db.query("SELECT 1 FROM event_feeds WHERE address = ?").get(idle.address)).toBeNull();
    expect(rowsOf(idle.address)).toEqual([]);
    expect(db.query("SELECT 1 FROM event_feeds WHERE address = ?").get(active.address)).not.toBeNull();
    // the active wallet's events are older than 30 days now: gone, the feed stays
    expect(rowsOf(active.address)).toEqual([]);
    expect((await feed(await login(active))).json.events).toEqual([]);
  });
});
