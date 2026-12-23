import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { toHex } from "viem";
import { createSiweMessage } from "viem/siwe";
import { CHAIN_ID, USDG, type Hex } from "@sealcove/core";
import { createApp, type App } from "../src/app.ts";
import { SIWE_STATEMENT } from "../src/auth.ts";
import type { ServerConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { DEFAULT_LIMITS } from "../src/limits.ts";
import { deliverDue, isPrivateIp, makeSender, parseWebhookUrl, pinnedLookup, queueEvents, rotateWebhookKey, sealLegacySecrets, signBody, type SendResult, type Sender } from "../src/notify.ts";
import type { Deps } from "../src/model.ts";
import { openSecret, sealSecret } from "../src/secretbox.ts";
import { FakeChain, TEST_WEBHOOK_KEY } from "./fake-chain.ts";
import { createHmac } from "node:crypto";

setDefaultTimeout(120_000);

const anvil = (i: number): Hex => toHex(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey!);
const KEYS = { requester: anvil(1), worker: anvil(2), arbiter: anvil(6), verifier: anvil(7), relayer: anvil(9) } as const;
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
const sent: { url: string; body: string; headers: Record<string, string> }[] = [];
let answer: SendResult = { status: 200 };
const sender: Sender = async (url, body, headers) => {
  sent.push({ url, body, headers });
  return answer;
};
const resolver = async (host: string) => (host === "internal.example.com" ? ["10.0.0.5"] : ["93.184.216.34"]);

const db = openDb(":memory:");
const chain = new FakeChain(config, () => now, KEYS.relayer, KEYS.verifier);
const app: App = createApp({ webhookKey: TEST_WEBHOOK_KEY, db, chain, config, now: () => now, webhookSender: sender, webhookResolver: resolver });
const d = { db, config, now: () => now, webhookKey: TEST_WEBHOOK_KEY } as unknown as Deps;

let ip = 0;
async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(new Request(`${BASE}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }), `10.2.${(ip >> 8) & 255}.${ip++ & 255}`);
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function login(account: PrivateKeyAccount): Promise<string> {
  const { json } = await call("GET", "/api/auth/nonce");
  const message = createSiweMessage({ domain: HOST, address: account.address, statement: SIWE_STATEMENT, uri: BASE, version: "1", chainId: CHAIN_ID, nonce: json.nonce, issuedAt: new Date(now * 1000) });
  const res = await call("POST", "/api/auth/verify?token=1", { body: { message, signature: await account.signMessage({ message }) } });
  expect(res.status).toBe(200);
  return res.json.token;
}

const requester = privateKeyToAccount(KEYS.requester);
const worker = privateKeyToAccount(KEYS.worker);
const stranger = privateKeyToAccount(generatePrivateKey());

const KEY_FIELDS = { requester_key: "k", commitment: "c", terms_hash: "t" };
function addTask(id: string, o: { requester: string; worker?: string; approvedAt?: number }) {
  // The schema's triggers only allow a task to start open, so rows are created open and filled in afterwards.
  db.query(
    `INSERT INTO tasks (id, state, category, summary, requester, requester_key, bounty_atomic, deadline_hours, review_window_hours, auto_release, commitment, terms_hash, created_at, updated_at)
     VALUES (?1, 'open', 'research', 'Compare carrier rates', ?2, ?3, 500000, 24, 24, 0, ?4, ?5, ?6, ?6)`,
  ).run(id, o.requester, KEY_FIELDS.requester_key, KEY_FIELDS.commitment, KEY_FIELDS.terms_hash, now);
  if (o.worker) db.query("UPDATE tasks SET worker = ?2, worker_key = 'wk', approved_at = ?3 WHERE id = ?1").run(id, o.worker, o.approvedAt ?? now);
  db.query("INSERT INTO milestones (task_id, idx, amount_atomic) VALUES (?1, 0, 500000)").run(id);
}

describe("URL and address safety", () => {
  test("private and reserved addresses are refused", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fe80::1", "fc00::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "not-an-ip"]) {
      expect(isPrivateIp(ip)).toBe(true);
    }
    for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111"]) expect(isPrivateIp(ip)).toBe(false);
  });
  test("only plain public https URLs parse", () => {
    expect(parseWebhookUrl("https://hooks.example.com/sealcove").hostname).toBe("hooks.example.com");
    for (const u of ["http://hooks.example.com/x", "https://localhost/x", "https://127.0.0.1/x", "https://[::1]/x", "https://user:pw@hooks.example.com/x", "https://intranet/x", "https://box.local/x", "https://hooks.example.com:22/x", "https://hooks.example.com/x#f", "ftp://hooks.example.com", "javascript:alert(1)", "", 7]) {
      expect(() => parseWebhookUrl(u)).toThrow();
    }
  });
});

describe("signing", () => {
  test("signature is the HMAC of '<t>.<body>'", () => {
    const sig = signBody("whsec_x", '{"a":1}', 1700000000);
    expect(sig).toBe(`t=1700000000,v1=${createHmac("sha256", "whsec_x").update('1700000000.{"a":1}').digest("hex")}`);
  });
  test("during a rotation a second v1 is signed with the previous secret", () => {
    const h = (s: string) => createHmac("sha256", s).update('1700000000.{"a":1}').digest("hex");
    expect(signBody("whsec_new", '{"a":1}', 1700000000, "whsec_old")).toBe(`t=1700000000,v1=${h("whsec_new")},v1=${h("whsec_old")}`);
  });
});

describe("pinned lookup", () => {
  type Answer = { err: Error | null; address: unknown; family: number | undefined };
  const look = (resolve: (h: string) => Promise<string[]>, all: boolean) =>
    new Promise<Answer>((done) => pinnedLookup(resolve)("hooks.example.com", { all }, (err, address, family) => done({ err, address, family })));

  test("hands the socket only addresses it vetted", async () => {
    const one = await look(async () => ["93.184.216.34"], false);
    expect(one).toEqual({ err: null, address: "93.184.216.34", family: 4 });
    const many = await look(async () => ["93.184.216.34", "2606:4700:4700::1111"], true);
    expect(many.address).toEqual([{ address: "93.184.216.34", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }]);
  });

  test("one private answer refuses the host, whatever the other answers say", async () => {
    expect((await look(async () => ["93.184.216.34", "10.0.0.5"], false)).err?.message).toBe("host resolves to a private address");
    expect((await look(async () => ["169.254.169.254"], true)).err?.message).toBe("host resolves to a private address");
    expect((await look(async () => [], false)).err?.message).toBe("host resolves to a private address");
    expect((await look(async () => Promise.reject(new Error("ENOTFOUND")), false)).err?.message).toBe("host did not resolve");
  });

  test("a rebinding record is vetted on the connection's own lookup", async () => {
    // First answer public, second private: whichever lookup a connection makes is the one that decides, so the socket
    // never connects to an address that was not checked.
    const answers = [["93.184.216.34"], ["10.0.0.5"]];
    const resolve = async () => answers.shift()!;
    expect((await look(resolve, false)).address).toBe("93.184.216.34");
    expect((await look(resolve, false)).err).not.toBeNull();
  });

  test("the sender never connects to a private host, named or literal", async () => {
    const send = makeSender(resolver);
    for (const url of ["https://internal.example.com/x", "https://10.0.0.5/x", "https://169.254.169.254/latest", "https://[::1]/x"]) {
      const r = await send(url, "{}", {});
      expect("error" in r && /private/.test(r.error)).toBe(true);
    }
  });
});

// Fresh wallets per test below, so the earlier tests' registrations and queues cannot interfere.
const wallet = () => privateKeyToAccount(generatePrivateKey());
const types = (address: string) => db.query<{ type: string }, [string]>("SELECT type FROM notify_events WHERE address = ? ORDER BY id").all(address).map((r) => r.type);
async function register(account: PrivateKeyAccount, url: string, events?: string[]) {
  const token = await login(account);
  const res = await call("POST", "/api/webhook", { token, body: events ? { url, events } : { url } });
  expect(res.status).toBe(200);
  return { token, secret: res.json.secret as string, json: res.json };
}
const hmac = (secret: string, t: string, body: string) => createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
function lockedTask(id: string, r: string, w: string, o: { arbiter?: string; deadlineAt?: number; reviewHours?: number } = {}) {
  addTask(id, { requester: r, worker: w, approvedAt: now - 1 });
  db.query("UPDATE milestones SET status='locked', agreement_id=?2, locked_at=?3, lock_tx=?4, arbiter=?5 WHERE task_id=?1").run(id, "0x" + id.padEnd(64, "a"), now, "0x" + "1".repeat(64), o.arbiter ?? null);
  if (o.deadlineAt) db.query("UPDATE tasks SET deadline_at = ?2 WHERE id = ?1").run(id, o.deadlineAt);
}
const deliver = (id: string, windowSeconds: number) =>
  db.query("UPDATE milestones SET status='delivered', receipt_hash=?2, delivered_at=?3, review_ends_at=?4, deliveries=1, deliver_tx=?5 WHERE task_id=?1").run(id, "0x" + "22".repeat(32), now, now + windowSeconds, "0x" + "3".repeat(64));

describe("payload", () => {
  test("carries the ids and the transaction a receiver needs, and no private field", async () => {
    const req = wallet();
    const wrk = wallet();
    await register(req, "https://p-req.example.com/h");
    await register(wrk, "https://p-wrk.example.com/h");
    now += 10;
    lockedTask("p000000000000001", req.address, wrk.address);
    db.query("UPDATE tasks SET deadline_at = ?2 WHERE id = ?1").run("p000000000000001", now + 86400);
    deliver("p000000000000001", 86400);
    db.query("UPDATE milestones SET status='released', released_at=?2, paid_atomic=500000, release_tx=?3 WHERE task_id=?1").run("p000000000000001", now, "0x" + "4".repeat(64));
    queueEvents(d);
    sent.length = 0;
    answer = { status: 200 };
    await deliverDue(d, sender);
    const bodyOf = (host: string, type: string) => JSON.parse(sent.find((s) => new URL(s.url).host === host && s.headers["x-sealcove-event"] === type)!.body);
    const locked = bodyOf("p-wrk.example.com", "milestone.locked");
    expect(locked).toMatchObject({ apiVersion: 1, taskId: "p000000000000001", milestone: 0, task: { deadlineAt: now + 86400, state: "open" } });
    expect(locked.milestoneStatus).toMatchObject({ amountAtomic: "500000", agreementId: "0x" + "p000000000000001".padEnd(64, "a"), txHash: "0x" + "1".repeat(64) });
    expect(bodyOf("p-req.example.com", "milestone.delivered").milestoneStatus).toMatchObject({ receiptHash: "0x" + "22".repeat(32), reviewEndsAt: now + 86400, txHash: "0x" + "3".repeat(64) });
    expect(bodyOf("p-wrk.example.com", "milestone.released").milestoneStatus).toMatchObject({ status: "released", paidAtomic: "500000", txHash: "0x" + "4".repeat(64) });
    for (const s of sent) for (const bad of ["requester_key", "commitment", "terms_hash", "worker_key"]) expect(s.body).not.toContain(bad);
  });

  test("a refund reaches the worker too", async () => {
    const req = wallet();
    const wrk = wallet();
    await register(req, "https://r-req.example.com/h");
    await register(wrk, "https://r-wrk.example.com/h");
    now += 10;
    lockedTask("r000000000000001", req.address, wrk.address);
    db.query("UPDATE milestones SET status='refunded', refunded_at=?2, paid_atomic=0, refund_tx=?3 WHERE task_id=?1").run("r000000000000001", now, "0x" + "5".repeat(64));
    queueEvents(d);
    expect(types(req.address)).toEqual(["milestone.refunded"]);
    expect(types(wrk.address)).toContain("milestone.refunded");
  });
});

describe("event selection", () => {
  test("only the chosen events are queued; a bad list is refused; re-registering keeps the choice", async () => {
    const req = wallet();
    const wrk = wallet();
    const token = await login(wrk);
    for (const events of [[], ["milestone.nope"], "milestone.locked", [1]]) {
      expect((await call("POST", "/api/webhook", { token, body: { url: "https://s-wrk.example.com/h", events } })).status).toBe(400);
    }
    const set = await register(wrk, "https://s-wrk.example.com/h", ["milestone.locked", "task.approved", "milestone.locked"]);
    expect(set.json.events).toEqual(["task.approved", "milestone.locked"]);
    now += 10;
    addTask("s000000000000001", { requester: req.address, worker: wrk.address, approvedAt: now }); // task.approved
    db.query("UPDATE milestones SET status='locked', agreement_id=?1, locked_at=?2 WHERE task_id='s000000000000001'").run("0x" + "55".repeat(32), now);
    db.query("UPDATE milestones SET status='refunded', refunded_at=?1, paid_atomic=0 WHERE task_id='s000000000000001'").run(now); // not chosen
    queueEvents(d);
    expect(types(wrk.address)).toEqual(["task.approved", "milestone.locked"]);
    expect((await call("GET", "/api/webhook", { token })).json.events).toEqual(["task.approved", "milestone.locked"]);
    // same URL, no `events`: the choice stays; with `events`: replaced; `null`: all again
    expect((await call("POST", "/api/webhook", { token, body: { url: "https://s-wrk.example.com/h" } })).json.events).toEqual(["task.approved", "milestone.locked"]);
    expect((await call("POST", "/api/webhook", { token, body: { url: "https://s-wrk.example.com/h", events: ["milestone.split"] } })).json.events).toEqual(["milestone.split"]);
    expect((await call("POST", "/api/webhook", { token, body: { url: "https://s-wrk.example.com/h", events: null } })).json.events.length).toBeGreaterThan(8);
  });
});

describe("secret rotation", () => {
  test("the same URL rotates with an overlap and keeps the queue; a new URL starts fresh", async () => {
    const wrk = wallet();
    const first = await register(wrk, "https://rot.example.com/h");
    const createdAt = db.query<{ created_at: number }, [string]>("SELECT created_at FROM webhooks WHERE address = ?").get(wrk.address)!.created_at;
    now += 10;
    addTask("t000000000000001", { requester: wallet().address, worker: wrk.address, approvedAt: now });
    queueEvents(d);
    expect(types(wrk.address)).toEqual(["task.approved"]);

    now += 60;
    const rot = await call("POST", "/api/webhook", { token: first.token, body: { url: "https://rot.example.com/h" } });
    const secret2 = rot.json.secret as string;
    expect(secret2).not.toBe(first.secret);
    expect(rot.json.previousSecretValidUntil).toBe(now + 86400);
    expect(db.query<{ created_at: number }, [string]>("SELECT created_at FROM webhooks WHERE address = ?").get(wrk.address)!.created_at).toBe(createdAt);
    expect(types(wrk.address)).toEqual(["task.approved"]); // still queued, not dropped

    sent.length = 0;
    answer = { status: 200 };
    await deliverDue(d, sender);
    const during = sent.find((s) => new URL(s.url).host === "rot.example.com")!;
    const [, t, v1a, v1b] = /^t=(\d+),v1=([0-9a-f]{64}),v1=([0-9a-f]{64})$/.exec(during.headers["x-sealcove-signature"]!)!;
    expect(v1a).toBe(hmac(secret2, t!, during.body));
    expect(v1b).toBe(hmac(first.secret, t!, during.body));
    expect((await call("GET", "/api/webhook", { token: first.token })).json.previousSecretValidUntil).toBe(now + 86400);

    // after the overlap only the new secret signs
    now += 86401;
    addTask("t000000000000002", { requester: wallet().address, worker: wrk.address, approvedAt: now });
    queueEvents(d);
    sent.length = 0;
    await deliverDue(d, sender);
    const after = sent.find((s) => new URL(s.url).host === "rot.example.com")!;
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(after.headers["x-sealcove-signature"]!)!;
    expect(m[2]).toBe(hmac(secret2, m[1]!, after.body));
    expect((await call("GET", "/api/webhook", { token: first.token })).json.previousSecretValidUntil).toBeNull();

    // a different URL is a new endpoint: queued events are dropped and there is no overlap
    addTask("t000000000000003", { requester: wallet().address, worker: wrk.address, approvedAt: now + 1 });
    now += 2;
    queueEvents(d);
    const moved = await call("POST", "/api/webhook", { token: first.token, body: { url: "https://other.example.com/h" } });
    expect(moved.json.previousSecretValidUntil).toBeNull();
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM notify_events WHERE address = ? AND delivered_at IS NULL").get(wrk.address)!.n).toBe(0);
  });

  test("registering the same URL again switches a dead endpoint back on", async () => {
    const wrk = wallet();
    const first = await register(wrk, "https://dead.example.com/h");
    db.query("UPDATE webhooks SET active = 0, failures = 10, deactivated_at = ?2 WHERE address = ?1").run(wrk.address, now);
    expect((await call("GET", "/api/webhook", { token: first.token })).json).toMatchObject({ active: false, deactivatedAt: now });
    expect((await call("POST", "/api/webhook", { token: first.token, body: { url: "https://dead.example.com/h" } })).status).toBe(200);
    expect((await call("GET", "/api/webhook", { token: first.token })).json).toMatchObject({ active: true, failures: 0, deactivatedAt: null });
  });

  test("a switched-off endpoint records when it was switched off", async () => {
    const req = wallet();
    await register(req, "https://off.example.com/h");
    now += 10;
    for (let i = 0; i < 10; i++) {
      const id = `o${String(i).padStart(15, "0")}`;
      lockedTask(id, req.address, wallet().address);
      db.query("UPDATE milestones SET status='refunded', refunded_at=?2, paid_atomic=0 WHERE task_id=?1").run(id, now);
    }
    queueEvents(d);
    db.query("UPDATE webhooks SET failures = 9 WHERE address = ?").run(req.address);
    db.query("UPDATE notify_events SET attempts = 5 WHERE address = ?").run(req.address);
    answer = { status: 500 };
    await deliverDue(d, sender);
    answer = { status: 200 };
    expect(db.query<{ active: number; deactivated_at: number | null }, [string]>("SELECT active, deactivated_at FROM webhooks WHERE address = ?").get(req.address)).toEqual({ active: 0, deactivated_at: now });
  });
});

const REMINDERS = ["milestone.review_ending", "milestone.claimable", "milestone.refundable", "milestone.ruling_due", "task.deadline_near"];

describe("reminders", () => {
  test("review_ending fires a quarter of a short window, or six hours of a long one, before it closes; claimable after", async () => {
    const req = wallet();
    const wrk = wallet();
    await register(req, "https://rem-req.example.com/h");
    await register(wrk, "https://rem-wrk.example.com/h");
    now += 10;
    // long window: lead is 6 h
    lockedTask("m000000000000001", req.address, wrk.address);
    deliver("m000000000000001", 86400);
    const longEnd = now + 86400;
    // short window: lead is 15 min
    lockedTask("m000000000000002", req.address, wrk.address);
    deliver("m000000000000002", 3600);
    const shortEnd = now + 3600;
    const reminders = (a: string) => types(a).filter((t) => REMINDERS.includes(t));
    queueEvents(d);
    expect(reminders(req.address)).toEqual([]);
    now = shortEnd - 900 - 1;
    queueEvents(d);
    expect(reminders(req.address)).toEqual([]);
    now = shortEnd - 900;
    queueEvents(d);
    queueEvents(d); // idempotent
    expect(reminders(req.address)).toEqual(["milestone.review_ending"]);
    expect(db.query<{ task_id: string }, [string]>("SELECT task_id FROM notify_events WHERE address = ? AND type = 'milestone.review_ending'").get(req.address)!.task_id).toBe("m000000000000002");
    now = longEnd - 6 * 3600;
    queueEvents(d);
    expect(reminders(req.address)).toEqual(["milestone.review_ending", "milestone.review_ending"]);
    expect(reminders(wrk.address)).toEqual(["milestone.claimable"]); // the short window is long over by now
    // the long window closed too: the worker can claim; the requester is not reminded about a window that is over
    now = longEnd + 1;
    queueEvents(d);
    expect(reminders(wrk.address)).toEqual(["milestone.claimable", "milestone.claimable"]);
    expect(reminders(req.address)).toEqual(["milestone.review_ending", "milestone.review_ending"]);
    // paid: nothing more is raised for it
    db.query("UPDATE milestones SET status='released', released_at=?1, paid_atomic=500000 WHERE task_id='m000000000000001'").run(now);
    queueEvents(d);
    expect(reminders(wrk.address).filter((t) => t === "milestone.claimable").length).toBe(2);
  });

  test("deadline_near for the worker, refundable for the requester once it has passed", async () => {
    const req = wallet();
    const wrk = wallet();
    await register(req, "https://dl-req.example.com/h");
    await register(wrk, "https://dl-wrk.example.com/h");
    now += 10;
    const deadline = now + 86400; // 24 h window: the lead is 6 h
    lockedTask("n000000000000001", req.address, wrk.address, { deadlineAt: deadline });
    db.query("UPDATE tasks SET deadline_hours = 24 WHERE id = 'n000000000000001'").run();
    const reminders = (a: string) => types(a).filter((t) => REMINDERS.includes(t));
    now = deadline - 6 * 3600 - 1;
    queueEvents(d);
    expect(reminders(wrk.address)).toEqual([]);
    now = deadline - 6 * 3600;
    queueEvents(d);
    queueEvents(d);
    expect(reminders(wrk.address)).toEqual(["task.deadline_near"]);
    expect(reminders(req.address)).toEqual([]);
    now = deadline;
    queueEvents(d);
    expect(reminders(req.address)).toEqual(["milestone.refundable"]);
    expect(reminders(wrk.address)).toEqual(["task.deadline_near"]); // nothing to warn about once the deadline passed
  });

  test("the arbiter is told a day before its ruling window closes", async () => {
    const arb = wallet();
    await register(arb, "https://arb2.example.com/h");
    now += 10;
    const r = wallet().address;
    const w = wallet().address;
    lockedTask("q000000000000001", r, w, { arbiter: arb.address });
    deliver("q000000000000001", 3600);
    const openedAt = now;
    db.query("UPDATE milestones SET status='disputed', disputed_at=?2, dispute_tx=?3 WHERE task_id=?1").run("q000000000000001", openedAt, "0x" + "6".repeat(64));
    queueEvents(d);
    expect(types(arb.address)).toEqual(["milestone.disputed"]);
    const due = openedAt + 14 * 86400 - 86400;
    now = due - 1;
    queueEvents(d);
    expect(types(arb.address)).toEqual(["milestone.disputed"]);
    now = due;
    queueEvents(d);
    expect(types(arb.address)).toEqual(["milestone.disputed", "milestone.ruling_due"]);
    sent.length = 0;
    answer = { status: 200 };
    await deliverDue(d, sender);
    const body = JSON.parse(sent.find((s) => s.headers["x-sealcove-event"] === "milestone.ruling_due")!.body);
    expect(body.milestoneStatus).toMatchObject({ status: "disputed", rulingEndsAt: openedAt + 14 * 86400, txHash: "0x" + "6".repeat(64) });
    // after the window only the default split is left: no reminder for it
    now = openedAt + 14 * 86400;
    queueEvents(d);
    expect(types(arb.address).filter((t) => t === "milestone.ruling_due").length).toBe(1);
  });
});

describe("delivery log and redelivery", () => {
  test("lists what was sent and what the endpoint answered, newest first, with paging", async () => {
    const req = wallet();
    const { token } = await register(req, "https://log.example.com/h");
    now += 10;
    for (let i = 0; i < 3; i++) {
      addTask(`l${String(i).padStart(15, "0")}`, { requester: req.address });
      db.query("INSERT INTO requests (task_id, worker, worker_key, pitch, created_at) VALUES (?1, ?2, 'wk', 'p', ?3)").run(`l${String(i).padStart(15, "0")}`, wallet().address, now);
    }
    queueEvents(d);
    answer = { status: 500 };
    await deliverDue(d, sender);
    const failing = (await call("GET", "/api/webhook/deliveries", { token })).json;
    expect(failing.deliveries.map((x: { status: string; attempts: number; lastStatus: number; lastError: string }) => [x.status, x.attempts, x.lastStatus, x.lastError])).toEqual(Array(3).fill(["pending", 1, 500, "endpoint answered 500"]));
    expect(failing.deliveries[0].id > failing.deliveries[2].id || Number(failing.deliveries[0].id.slice(4)) > Number(failing.deliveries[2].id.slice(4))).toBe(true);
    expect(failing.deliveries[0].nextAttemptAt).toBe(now + 60);

    answer = { status: 200 };
    now += 61;
    await deliverDue(d, sender);
    const all = (await call("GET", "/api/webhook/deliveries?status=delivered", { token })).json;
    expect(all.deliveries.length).toBe(3);
    expect(all.deliveries[0]).toMatchObject({ type: "request.received", status: "delivered", attempts: 2, lastStatus: 200, lastError: null, deliveredAt: now, nextAttemptAt: null, milestone: null });
    const page1 = (await call("GET", "/api/webhook/deliveries?limit=2", { token })).json;
    expect(page1.deliveries.length).toBe(2);
    const page2 = (await call("GET", `/api/webhook/deliveries?limit=2&before=${page1.nextBefore}`, { token })).json;
    expect(page2.deliveries.length).toBe(1);
    expect(page2.nextBefore).toBeNull();
    expect((await call("GET", "/api/webhook/deliveries?status=pending", { token })).json.deliveries).toEqual([]);
    for (const q of ["status=nope", "limit=0", "limit=201", "limit=x", "before=0"]) expect((await call("GET", `/api/webhook/deliveries?${q}`, { token })).status).toBe(400);
    expect((await call("GET", "/api/webhook/deliveries")).status).toBe(401);
  });

  test("redeliver queues one of the caller's own events again, under the same id", async () => {
    const req = wallet();
    const other = wallet();
    const { token } = await register(req, "https://redo.example.com/h");
    const theirs = await register(other, "https://redo-other.example.com/h");
    now += 10;
    addTask("k000000000000001", { requester: req.address });
    db.query("INSERT INTO requests (task_id, worker, worker_key, pitch, created_at) VALUES ('k000000000000001', ?1, 'wk', 'p', ?2)").run(wallet().address, now);
    queueEvents(d);
    answer = { status: 200 };
    await deliverDue(d, sender);
    const id = (await call("GET", "/api/webhook/deliveries", { token })).json.deliveries[0].id as string;

    expect((await call("POST", "/api/webhook/redeliver", { token, body: { id } })).json).toEqual({ ok: true, id, queued: true });
    expect((await call("GET", "/api/webhook/deliveries?status=pending", { token })).json.deliveries.map((x: { id: string }) => x.id)).toEqual([id]);
    sent.length = 0;
    await deliverDue(d, sender);
    const again = sent.find((s) => new URL(s.url).host === "redo.example.com")!;
    expect(again.headers["x-sealcove-delivery"]).toBe(id);
    expect(again.headers["x-sealcove-attempt"]).toBe("1");
    expect(JSON.parse(again.body).id).toBe(id);

    expect((await call("POST", "/api/webhook/redeliver", { token: theirs.token, body: { id } })).status).toBe(404); // not their event
    for (const bad of ["evt_x", "12", "", 5]) expect((await call("POST", "/api/webhook/redeliver", { token, body: { id: bad } })).status).toBe(400);
    expect((await call("POST", "/api/webhook/redeliver", { token, body: { id: "evt_999999999" } })).status).toBe(404);
    db.query("UPDATE webhooks SET active = 0 WHERE address = ?").run(req.address);
    expect((await call("POST", "/api/webhook/redeliver", { token, body: { id } })).status).toBe(409);
  });
});

describe("webhook routes", () => {
  test("need sign-in, validate the URL, show the secret once", async () => {
    expect((await call("GET", "/api/webhook")).status).toBe(401);
    const t = await login(requester);
    expect((await call("GET", "/api/webhook", { token: t })).json).toEqual({ url: null, availableEvents: expect.arrayContaining(["milestone.locked", "task.deadline_near"]) });
    expect((await call("POST", "/api/webhook", { token: t, body: { url: "http://hooks.example.com/x" } })).status).toBe(400);
    expect((await call("POST", "/api/webhook", { token: t, body: { url: "https://internal.example.com/x" } })).status).toBe(400);
    const set = await call("POST", "/api/webhook", { token: t, body: { url: "https://hooks.example.com/sealcove" } });
    expect(set.status).toBe(200);
    expect(set.json.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    const got = (await call("GET", "/api/webhook", { token: t })).json;
    expect(got.url).toBe("https://hooks.example.com/sealcove");
    expect(got.active).toBe(true);
    expect(JSON.stringify(got)).not.toContain("whsec_");
    // a new registration rotates the secret
    const again = await call("POST", "/api/webhook", { token: t, body: { url: "https://hooks.example.com/sealcove" } });
    expect(again.json.secret).not.toBe(set.json.secret);
  });

  test("test event is signed and reports the endpoint's answer; delete removes it", async () => {
    const t = await login(requester);
    sent.length = 0;
    const secret = (await call("POST", "/api/webhook", { token: t, body: { url: "https://hooks.example.com/sealcove" } })).json.secret as string;
    answer = { status: 200 };
    const ok = await call("POST", "/api/webhook/test", { token: t });
    expect(ok.json).toEqual({ ok: true, status: 200, error: null });
    const s = sent.at(-1)!;
    expect(s.headers["x-sealcove-event"]).toBe("webhook.test");
    // this wallet registered the same URL in the test above, so this is a rotation: the old secret signs next to the new one
    const m = /^t=(\d+),v1=([0-9a-f]{64})(?:,v1=([0-9a-f]{64}))?$/.exec(s.headers["x-sealcove-signature"]!)!;
    expect(m[2]).toBe(createHmac("sha256", secret).update(`${m[1]}.${s.body}`).digest("hex"));
    answer = { status: 500 };
    expect((await call("POST", "/api/webhook/test", { token: t })).json.ok).toBe(false);
    answer = { status: 200 };
    expect((await call("POST", "/api/webhook/delete", { token: t })).json).toEqual({ ok: true, removed: true });
    expect((await call("POST", "/api/webhook/test", { token: t })).status).toBe(404);
  });
});

describe("events", () => {
  test("only events after registration, to the right wallet, once; no private fields", async () => {
    const tr = await login(requester);
    const tw = await login(worker);
    // history before any registration
    addTask("aaaaaaaaaaaaaaaa", { requester: requester.address, worker: worker.address, approvedAt: now - 100 });
    now += 10;
    await call("POST", "/api/webhook", { token: tr, body: { url: "https://req.example.com/h" } });
    await call("POST", "/api/webhook", { token: tw, body: { url: "https://wrk.example.com/h" } });
    now += 10;
    expect(queueEvents(d)).toBe(0); // nothing happened since registering

    // live activity on the old task and a new request on it
    db.query("UPDATE milestones SET status='locked', agreement_id=?1, locked_at=?2 WHERE task_id='aaaaaaaaaaaaaaaa'").run("0x" + "11".repeat(32), now);
    db.query("INSERT INTO requests (task_id, worker, worker_key, pitch, created_at) VALUES ('aaaaaaaaaaaaaaaa', ?1, 'wk', 'I can do this', ?2)").run(stranger.address, now);
    expect(queueEvents(d)).toBe(2); // locked -> worker, request.received -> requester
    expect(queueEvents(d)).toBe(0); // idempotent

    sent.length = 0;
    answer = { status: 204 };
    expect(await deliverDue(d, sender)).toBe(2);
    const byUrl = Object.fromEntries(sent.map((s) => [new URL(s.url).host, JSON.parse(s.body)]));
    expect(byUrl["req.example.com"].type).toBe("request.received");
    expect(byUrl["req.example.com"].counterparty).toBe(stranger.address);
    expect(byUrl["wrk.example.com"].type).toBe("milestone.locked");
    expect(byUrl["wrk.example.com"].url).toBe("https://sealcove.test/app/#/task/aaaaaaaaaaaaaaaa");
    for (const s of sent) for (const bad of ["I can do this", "requester_key", "commitment", "terms_hash"]) expect(s.body).not.toContain(bad);

    // delivery -> requester; release -> worker; both exactly once
    now += 60;
    db.query("UPDATE milestones SET status='delivered', receipt_hash=?1, delivered_at=?2, deliveries=1 WHERE task_id='aaaaaaaaaaaaaaaa'").run("0x" + "22".repeat(32), now);
    expect(queueEvents(d)).toBe(1);
    db.query("UPDATE milestones SET status='released', released_at=?1, paid_atomic=500000 WHERE task_id='aaaaaaaaaaaaaaaa'").run(now);
    expect(queueEvents(d)).toBe(1);
    sent.length = 0;
    expect(await deliverDue(d, sender)).toBe(2);
    expect(sent.map((s) => s.headers["x-sealcove-event"]).sort()).toEqual(["milestone.delivered", "milestone.released"]);
    expect(await deliverDue(d, sender)).toBe(0);
  });

  test("an arbiter with a webhook hears about a dispute", async () => {
    const arbiter = privateKeyToAccount(KEYS.arbiter);
    const ta = await login(arbiter);
    await call("POST", "/api/webhook", { token: ta, body: { url: "https://arb.example.com/h" } });
    now += 5;
    addTask("bbbbbbbbbbbbbbbb", { requester: requester.address, worker: worker.address, approvedAt: now - 1 });
    db.query("UPDATE milestones SET status='locked', agreement_id=?1, locked_at=?2, arbiter=?3 WHERE task_id='bbbbbbbbbbbbbbbb'").run("0x" + "33".repeat(32), now, arbiter.address);
    db.query("UPDATE milestones SET status='delivered', receipt_hash=?1, delivered_at=?2, deliveries=1 WHERE task_id='bbbbbbbbbbbbbbbb'").run("0x" + "44".repeat(32), now);
    db.query("UPDATE milestones SET status='disputed', disputed_at=?1 WHERE task_id='bbbbbbbbbbbbbbbb'").run(now);
    queueEvents(d);
    sent.length = 0;
    await deliverDue(d, sender);
    const hosts = sent.map((s) => `${new URL(s.url).host}:${s.headers["x-sealcove-event"]}`);
    expect(hosts).toContain("arb.example.com:milestone.disputed");
  });

  test("failures back off, give up after six tries, and a dead endpoint is switched off", async () => {
    const tr = await login(requester);
    await call("POST", "/api/webhook", { token: tr, body: { url: "https://req.example.com/h" } });
    db.query("DELETE FROM notify_events").run();
    now += 5;
    for (let i = 0; i < 11; i++) {
      const id = `c${String(i).padStart(15, "0")}`;
      addTask(id, { requester: requester.address, worker: worker.address, approvedAt: now - 1 });
      db.query("UPDATE milestones SET status='locked', agreement_id=?2, locked_at=?3 WHERE task_id=?1").run(id, "0x" + String(i + 1).padStart(64, "0"), now);
      db.query("UPDATE milestones SET status='refunded', refunded_at=?2, paid_atomic=0 WHERE task_id=?1").run(id, now);
    }
    queueEvents(d);
    answer = { status: 503 };
    const before = sent.length;
    for (let round = 0; round < 80 && (db.query<{ active: number }, []>(`SELECT active FROM webhooks WHERE address = '${requester.address}'`).get()!.active === 1); round++) {
      await deliverDue(d, sender);
      now += 43200 + 1;
    }
    // never more than 3 attempts to one endpoint inside a single pass
    expect(sent.length - before).toBeGreaterThan(0);
    const w = db.query<{ active: number; failures: number }, []>("SELECT active, failures FROM webhooks WHERE address = '" + requester.address + "'").get()!;
    expect(w.failures).toBeGreaterThanOrEqual(10);
    expect(w.active).toBe(0);
    const gaveUp = db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM notify_events WHERE address = ? AND failed_at IS NOT NULL").get(requester.address)!.n;
    expect(gaveUp).toBeGreaterThanOrEqual(10);
    answer = { status: 200 };
  });
});

describe("fairness", () => {
  test("a dead endpoint gets at most 3 tries per pass", async () => {
    db.query("DELETE FROM notify_events").run();
    db.query("UPDATE webhooks SET active = 1, failures = 0").run();
    now += 5;
    for (let i = 0; i < 15; i++) {
      const id = `d${String(i).padStart(15, "0")}`;
      addTask(id, { requester: requester.address, worker: worker.address, approvedAt: now - 1 });
      db.query("UPDATE milestones SET status='locked', agreement_id=?2, locked_at=?3 WHERE task_id=?1").run(id, "0x" + String(i + 100).padStart(64, "0"), now);
    }
    queueEvents(d); // 15 for the worker (task.approved? approvedAt is before registration) -> locked events only
    sent.length = 0;
    const calls: Record<string, number> = {};
    const dead: Sender = async (url) => {
      const h = new URL(url).host;
      calls[h] = (calls[h] ?? 0) + 1;
      return h === "wrk.example.com" ? { status: 500 } : { status: 200 };
    };
    await deliverDue(d, dead);
    expect(calls["wrk.example.com"]).toBe(3);
  });
});

describe("secrets at rest", () => {
  const stored = (address: string) => db.query<{ secret: string; prev_secret: string | null }, [string]>("SELECT secret, prev_secret FROM webhooks WHERE address = ?").get(address)!;

  test("the database holds sealed secrets, also across a rotation, and deliveries still verify", async () => {
    const wrk = wallet();
    const first = await register(wrk, "https://seal.example.com/h");
    expect(stored(wrk.address).secret).toMatch(/^enc1:/);
    expect(JSON.stringify(stored(wrk.address))).not.toContain(first.secret);
    const rot = await call("POST", "/api/webhook", { token: first.token, body: { url: "https://seal.example.com/h" } });
    const row = stored(wrk.address);
    expect(row.secret).toMatch(/^enc1:/);
    expect(row.prev_secret).toMatch(/^enc1:/);
    expect(JSON.stringify(row)).not.toContain(first.secret);
    expect(JSON.stringify(row)).not.toContain(rot.json.secret);
    now += 10;
    addTask("u000000000000001", { requester: wallet().address, worker: wrk.address, approvedAt: now });
    queueEvents(d);
    sent.length = 0;
    answer = { status: 200 };
    await deliverDue(d, sender);
    const s = sent.find((x) => new URL(x.url).host === "seal.example.com")!;
    const [, t, v1a, v1b] = /^t=(\d+),v1=([0-9a-f]{64}),v1=([0-9a-f]{64})$/.exec(s.headers["x-sealcove-signature"]!)!;
    expect(v1a).toBe(hmac(rot.json.secret, t!, s.body));
    expect(v1b).toBe(hmac(first.secret, t!, s.body));
  });

  test("secrets stored in the clear by an earlier version are sealed once, and keep working", async () => {
    const wrk = wallet();
    db.query("INSERT INTO webhooks (address, url, secret, active, created_at, failures, prev_secret, prev_secret_until) VALUES (?1, 'https://legacy.example.com/h', 'whsec_clear', 1, ?2, 0, 'whsec_oldclear', ?3)").run(wrk.address, now, now + 3600);
    expect(sealLegacySecrets(db, TEST_WEBHOOK_KEY)).toBeGreaterThanOrEqual(1);
    expect(sealLegacySecrets(db, TEST_WEBHOOK_KEY)).toBe(0);
    const row = stored(wrk.address);
    expect(row.secret).toMatch(/^enc1:/);
    expect(row.prev_secret).toMatch(/^enc1:/);
    now += 10;
    addTask("u000000000000002", { requester: wallet().address, worker: wrk.address, approvedAt: now });
    queueEvents(d);
    sent.length = 0;
    await deliverDue(d, sender);
    const s = sent.find((x) => new URL(x.url).host === "legacy.example.com")!;
    const [, t, v1a, v1b] = /^t=(\d+),v1=([0-9a-f]{64}),v1=([0-9a-f]{64})$/.exec(s.headers["x-sealcove-signature"]!)!;
    expect(v1a).toBe(hmac("whsec_clear", t!, s.body));
    expect(v1b).toBe(hmac("whsec_oldclear", t!, s.body));
  });

  test("a secret that cannot be opened fails the delivery, never sends unsigned, never throws", async () => {
    const wrk = wallet();
    await register(wrk, "https://wrongkey.example.com/h");
    now += 10;
    addTask("u000000000000003", { requester: wallet().address, worker: wrk.address, approvedAt: now });
    queueEvents(d);
    sent.length = 0;
    const otherKey = { ...d, webhookKey: Buffer.alloc(32, 9) } as Deps;
    expect(await deliverDue(otherKey, sender)).toBe(0);
    expect(sent.filter((x) => new URL(x.url).host === "wrongkey.example.com")).toEqual([]);
    const ev = db.query<{ attempts: number; last_error: string }, [string]>("SELECT attempts, last_error FROM notify_events WHERE address = ?").get(wrk.address)!;
    expect(ev.attempts).toBe(1);
    expect(ev.last_error).toMatch(/cannot be opened/);
    // with the right key the retry goes out
    now += 61;
    expect(await deliverDue(d, sender)).toBeGreaterThanOrEqual(1);
  });

  test("a sealed secret copied onto another wallet's row does not open", async () => {
    const a = wallet();
    const b = wallet();
    await register(a, "https://copy-a.example.com/h");
    await register(b, "https://copy-b.example.com/h");
    db.query("UPDATE webhooks SET secret = ?2 WHERE address = ?1").run(b.address, stored(a.address).secret);
    now += 10;
    addTask("u000000000000004", { requester: wallet().address, worker: b.address, approvedAt: now });
    queueEvents(d);
    sent.length = 0;
    await deliverDue(d, sender);
    expect(sent.filter((x) => new URL(x.url).host === "copy-b.example.com")).toEqual([]);
  });
});

describe("delivery in parallel", () => {
  test("different wallets go out together, one wallet's events one after the other", async () => {
    const wallets = [wallet(), wallet(), wallet()];
    for (const [i, w] of wallets.entries()) await register(w, `https://par${i}.example.com/h`);
    now += 10;
    for (const [i, w] of wallets.entries()) {
      for (let k = 0; k < 2; k++) addTask(`v${i}0000000000000${k}`, { requester: wallet().address, worker: w.address, approvedAt: now });
    }
    queueEvents(d);
    const open = new Map<string, number>();
    const gate = Promise.withResolvers<void>();
    let started = 0;
    let maxTogether = 0;
    let maxPerHost = 0;
    const gated: Sender = async (url) => {
      const host = new URL(url).host;
      open.set(host, (open.get(host) ?? 0) + 1);
      maxPerHost = Math.max(maxPerHost, open.get(host)!);
      started++;
      maxTogether = Math.max(maxTogether, [...open.values()].reduce((a, b) => a + b, 0));
      if (started >= 3) gate.resolve();
      // the first three sends can only finish once all three have begun: sequential delivery would never get there
      const ok = await Promise.race([gate.promise.then(() => true), Bun.sleep(2000).then(() => false)]);
      open.set(host, open.get(host)! - 1);
      return ok ? { status: 200 } : { error: "serialized" };
    };
    const delivered = await deliverDue(d, gated);
    expect(delivered).toBe(6);
    expect(maxTogether).toBe(3);
    expect(maxPerHost).toBe(1);
  });
});

describe("webhook pass", () => {
  test("a pass already running is joined, not doubled; with no switched-on webhook it does nothing", async () => {
    const db3 = openDb(":memory:");
    const calls: string[] = [];
    const app3 = createApp({ webhookKey: TEST_WEBHOOK_KEY, db: db3, chain: new FakeChain(config, () => now, KEYS.relayer, KEYS.verifier), config, now: () => now, webhookSender: async (url) => (calls.push(url), { status: 200 }), webhookResolver: resolver });
    const t = await (async () => {
      const acct = wallet();
      const { json } = await app3.fetch(new Request(`${BASE}/api/auth/nonce`)).then(async (r) => ({ json: await r.json() }));
      const message = createSiweMessage({ domain: HOST, address: acct.address, statement: SIWE_STATEMENT, uri: BASE, version: "1", chainId: CHAIN_ID, nonce: json.nonce, issuedAt: new Date(now * 1000) });
      const res = await app3.fetch(new Request(`${BASE}/api/auth/verify?token=1`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, signature: await acct.signMessage({ message }) }) }), "10.9.0.1");
      return { token: (await res.json()).token as string, acct };
    })();
    // nothing registered: the pass is a no-op
    await app3.notify();
    expect(calls).toEqual([]);
    const reg = await app3.fetch(new Request(`${BASE}/api/webhook`, { method: "POST", headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json" }, body: JSON.stringify({ url: "https://join.example.com/h" }) }), "10.9.0.1");
    expect(reg.status).toBe(200);
    const first = app3.notify();
    const second = app3.notify();
    expect(second).toBe(first);
    await first;
    expect(app3.notify()).not.toBe(first); // a finished pass is not reused
    await app3.notify();
  });
});

describe("webhook queue metrics", () => {
  const fresh = () => {
    const dbm = openDb(":memory:");
    const appm = createApp({ webhookKey: TEST_WEBHOOK_KEY, db: dbm, chain: new FakeChain(config, () => now, KEYS.relayer, KEYS.verifier), config, now: () => now, webhookSender: sender, webhookResolver: resolver });
    return { dbm, appm };
  };
  const metrics = async (appm: App) => (await appm.fetch(new Request(`${BASE}/api/metrics`))).json() as Promise<{ webhooks: Record<string, number | null> }>;
  const event = (dbm: ReturnType<typeof openDb>, address: string, n: number, o: { nextAt: number; delivered?: number; failed?: number }) =>
    dbm.query("INSERT INTO notify_events (address, type, task_id, idx, ref, occurred_at, next_at, delivered_at, failed_at) VALUES (?1, 'task.approved', ?2, -1, ?3, ?4, ?5, ?6, ?7)").run(address, `m${String(n).padStart(15, "0")}`, `r${n}`, o.nextAt, o.nextAt, o.delivered ?? null, o.failed ?? null);

  test("an empty queue reports zeros and no lag", async () => {
    const { appm } = fresh();
    now += 60;
    expect((await metrics(appm)).webhooks).toEqual({ active: 0, switchedOff: 0, pending: 0, overdue: 0, oldestDueSeconds: null, failedLast24h: 0 });
    const text = await (await appm.fetch(new Request(`${BASE}/metrics`))).text();
    expect(text).toContain('sealcove_webhook_events{state="pending"} 0');
    expect(text).not.toMatch(/^sealcove_webhook_oldest_due_seconds /m); // nothing due: the HELP line stays, there is no sample
  });

  test("counts waiting, overdue and given-up events, and how long the oldest due one has waited", async () => {
    const { dbm, appm } = fresh();
    const on = wallet().address;
    const off = wallet().address;
    dbm.query("INSERT INTO webhooks (address, url, secret, active, created_at, failures) VALUES (?1, 'https://a.example.com/h', 's', 1, ?3, 0), (?2, 'https://b.example.com/h', 's', 0, ?3, 10)").run(on, off, now - 1000);
    now += 60;
    event(dbm, on, 1, { nextAt: now - 600 }); // overdue
    event(dbm, on, 2, { nextAt: now - 30 }); // due, not overdue
    event(dbm, on, 3, { nextAt: now + 300 }); // backing off
    event(dbm, on, 4, { nextAt: now - 900, delivered: now - 800 }); // delivered: not waiting
    event(dbm, on, 5, { nextAt: now - 900, failed: now - 100 }); // given up today
    event(dbm, on, 6, { nextAt: now - 900, failed: now - 3 * 86400 }); // given up long ago
    event(dbm, off, 7, { nextAt: now - 900 }); // its webhook is switched off: not counted
    expect((await metrics(appm)).webhooks).toEqual({ active: 1, switchedOff: 1, pending: 3, overdue: 1, oldestDueSeconds: 600, failedLast24h: 1 });
    const text = await (await appm.fetch(new Request(`${BASE}/metrics`))).text();
    for (const line of ['sealcove_webhooks{state="active"} 1', 'sealcove_webhooks{state="switched_off"} 1', 'sealcove_webhook_events{state="pending"} 3', 'sealcove_webhook_events{state="overdue"} 1', 'sealcove_webhook_events{state="failed_last_day"} 1', "sealcove_webhook_oldest_due_seconds 600"]) {
      expect(text).toContain(line);
    }
    expect(JSON.stringify(await metrics(appm))).not.toContain(on); // counts only, never an address
  });
});

describe("key rotation", () => {
  const OLD = Buffer.alloc(32, 3);
  const NEW = Buffer.alloc(32, 4);
  const setup = () => {
    const dbk = openDb(":memory:");
    const a = wallet().address;
    const b = wallet().address;
    dbk.query("INSERT INTO webhooks (address, url, secret, active, created_at, failures, prev_secret, prev_secret_until) VALUES (?1, 'https://r1.example.com/h', ?2, 1, ?4, 0, ?3, ?5), (?6, 'https://r2.example.com/h', ?7, 1, ?4, 0, NULL, NULL)")
      .run(a, sealSecret(OLD, "whsec_a", a), sealSecret(OLD, "whsec_a_prev", a), now, now + 3600, b, "whsec_b_clear");
    return { dbk, a, b };
  };
  const row = (dbk: ReturnType<typeof openDb>, address: string) => dbk.query<{ secret: string; prev_secret: string | null }, [string]>("SELECT secret, prev_secret FROM webhooks WHERE address = ?").get(address)!;

  test("every secret, the previous one and any still in the clear, now opens with the new key and only with it", () => {
    const { dbk, a, b } = setup();
    expect(rotateWebhookKey(dbk, OLD, NEW)).toBe(2);
    expect(openSecret(NEW, row(dbk, a).secret, a)).toBe("whsec_a");
    expect(openSecret(NEW, row(dbk, a).prev_secret!, a)).toBe("whsec_a_prev");
    expect(openSecret(NEW, row(dbk, b).secret, b)).toBe("whsec_b_clear");
    expect(row(dbk, b).prev_secret).toBeNull();
    expect(() => openSecret(OLD, row(dbk, a).secret, a)).toThrow();
  });

  test("one secret the old key cannot open aborts everything and changes nothing", () => {
    const { dbk, a, b } = setup();
    const before = [row(dbk, a), row(dbk, b)];
    dbk.query("UPDATE webhooks SET secret = ?2 WHERE address = ?1").run(b, sealSecret(Buffer.alloc(32, 9), "whsec_other", b)); // sealed under a third key
    const broken = row(dbk, b);
    expect(() => rotateWebhookKey(dbk, OLD, NEW)).toThrow();
    expect(row(dbk, a)).toEqual(before[0]!);
    expect(row(dbk, b)).toEqual(broken);
  });
});
