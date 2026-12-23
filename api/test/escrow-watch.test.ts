import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { toHex } from "viem";
import { CHAIN_ID, USDG, ZERO_ADDRESS, Status, agreementIdOf, randomHex, type Hex } from "@sealcove/core";
import { createApp } from "../src/app.ts";
import type { ServerConfig } from "../src/config.ts";
import { settingsFromEnv } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { DEFAULT_LIMITS } from "../src/limits.ts";
import { createEscrowWatcher } from "../src/watch-escrow.ts";
import { FakeChain, TEST_WEBHOOK_KEY } from "./fake-chain.ts";

const anvil = (i: number): Hex => toHex(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey!);
const KEYS = { requester: anvil(1), worker: anvil(2), arbiter: anvil(6), relayer: anvil(9) } as const;
const requester = privateKeyToAccount(KEYS.requester).address;
const worker = privateKeyToAccount(KEYS.worker).address;
const ARBITER = privateKeyToAccount(KEYS.arbiter).address;
const TERMS = `0x${"ab".repeat(32)}` as const;
const ZERO_HASH = `0x${"00".repeat(32)}` as const;

const config: ServerConfig = {
  chainId: CHAIN_ID,
  rpcUrl: "http://127.0.0.1:8545",
  explorerUrl: "https://explorer.test",
  usdg: { address: USDG.address, name: USDG.name, version: USDG.version, decimals: USDG.decimals },
  escrow: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  arbiter: ARBITER,
  verifier: null,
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
const REVIEW_SECONDS = 3600;

/** A task row with one milestone, created open as the schema's triggers demand, with its agreement id set (still pending). */
function seedTask(db: Database, id: string, agreementId: string): void {
  db.query(
    `INSERT INTO tasks (id, state, category, summary, requester, requester_key, bounty_atomic, deadline_hours, review_window_hours, auto_release, commitment, terms_hash, created_at, updated_at)
     VALUES (?1, 'open', 'research', 'Compare carrier rates', ?2, 'k', 500000, 24, 1, 0, 'c', ?3, ?4, ?4)`,
  ).run(id, requester, TERMS, now);
  db.query("INSERT INTO milestones (task_id, idx, amount_atomic) VALUES (?1, 0, 500000)").run(id);
  db.query("UPDATE milestones SET agreement_id = ?2 WHERE task_id = ?1").run(id, agreementId);
}

/** Puts a locked agreement on the fake chain; the deadline is a day away. */
function lockOnChain(chain: FakeChain, id: Hex, deadline: number): void {
  chain.agreements.set(id.toLowerCase(), {
    payer: requester,
    payee: worker,
    amount: 500_000n,
    deadline: BigInt(deadline),
    status: Status.Locked,
    termsHash: TERMS,
    reviewWindow: REVIEW_SECONDS,
    reviewEnds: 0n,
    disputedAt: 0n,
    arbiter: ARBITER,
    verifier: ZERO_ADDRESS,
    receiptHash: ZERO_HASH,
    delivered: new Set(),
    logs: [],
  });
}

/** Tasks with locked agreements on the fake chain and a watcher whose task sync is a recorder. */
function fixture(o: { tasks: number; maxTasksPerPass?: number; maxSpan?: bigint; syncTask?: (id: string) => Promise<void> }) {
  const db = openDb(":memory:");
  const chain = new FakeChain(config, () => now, KEYS.relayer);
  const ids = Array.from({ length: o.tasks }, (_, i): Hex => `0x${(i + 1).toString(16).padStart(64, "0")}`);
  const taskIds = ids.map((_, i) => `a${i.toString(16).padStart(15, "0")}`);
  ids.forEach((id, i) => {
    seedTask(db, taskIds[i]!, id);
    lockOnChain(chain, id, now + 86_400);
  });
  const synced: string[] = [];
  const logs: string[] = [];
  const watcher = createEscrowWatcher({
    db,
    chain,
    syncTask: async (id) => {
      synced.push(id);
      await o.syncTask?.(id);
    },
    log: (m) => logs.push(m),
    maxTasksPerPass: o.maxTasksPerPass,
    maxSpan: o.maxSpan,
  });
  /** A direct delivery by the worker: one escrow event in one new block. */
  const deliver = (i: number) => chain.directDeliver(ids[i]!, randomHex(32), worker);
  return { db, chain, ids, taskIds, synced, logs, watcher, deliver };
}

describe("which tasks a pass syncs", () => {
  test("an event of a known agreement syncs its task once, even when the overlap re-reads it; unknown agreements are ignored", async () => {
    const f = fixture({ tasks: 2 });
    await f.watcher.pass(); // starts at the head
    f.deliver(0);
    // An agreement this server never approved: the escrow is shared with every other user of the contract.
    const stranger: Hex = `0x${"ee".repeat(32)}`;
    lockOnChain(f.chain, stranger, now + 86_400);
    f.chain.directDeliver(stranger, randomHex(32), worker);
    await f.watcher.pass();
    expect(f.synced).toEqual([f.taskIds[0]!]);
    await f.watcher.pass();
    await f.watcher.pass();
    expect(f.synced).toEqual([f.taskIds[0]!]);
    // A later event of the same agreement is new information.
    f.deliver(0);
    await f.watcher.pass();
    expect(f.synced).toEqual([f.taskIds[0]!, f.taskIds[0]!]);
  });

  test("history before the watcher started is left to the sweeper", async () => {
    const f = fixture({ tasks: 1 });
    f.deliver(0);
    f.chain.mineBlocks(5n);
    await f.watcher.pass();
    expect(f.synced).toEqual([]);
  });

  test("several events of one task in one pass sync it once", async () => {
    const f = fixture({ tasks: 1 });
    await f.watcher.pass();
    f.deliver(0);
    f.deliver(0);
    f.deliver(0);
    await f.watcher.pass();
    expect(f.synced).toEqual([f.taskIds[0]!]);
  });

  test("a task that shares the pass with others is synced once per event burst, in the order the events came", async () => {
    const f = fixture({ tasks: 3 });
    await f.watcher.pass();
    f.deliver(2);
    f.deliver(0);
    f.deliver(2);
    await f.watcher.pass();
    expect(f.synced).toEqual([f.taskIds[2]!, f.taskIds[0]!]);
  });

  test("a reorg that replaces the block of an event syncs the task again", async () => {
    const f = fixture({ tasks: 1 });
    await f.watcher.pass();
    f.deliver(0);
    await f.watcher.pass();
    expect(f.synced).toHaveLength(1);
    // Same agreement, same block number, another block hash: the head was reorged and the event may differ now.
    f.chain.reorgHead();
    await f.watcher.pass();
    expect(f.synced).toEqual([f.taskIds[0]!, f.taskIds[0]!]);
  });
});

describe("cursor and failures", () => {
  test("a failing RPC keeps the cursor, logs once per streak, and nothing mined meanwhile is skipped", async () => {
    const f = fixture({ tasks: 2 });
    await f.watcher.pass();
    f.deliver(0);
    f.chain.failBlockNumber = 1;
    await f.watcher.pass();
    f.chain.mineBlocks(20n);
    f.deliver(1);
    // Enough failures that halving the range cannot get around them.
    f.chain.failEscrowLogs = 1000;
    await f.watcher.pass();
    f.chain.failEscrowLogs = 0;
    f.chain.mineBlocks(20n);
    await f.watcher.pass();
    expect(f.synced).toEqual([f.taskIds[0]!, f.taskIds[1]!]);
    expect(f.logs.filter((m) => /failed/.test(m))).toHaveLength(1);
    expect(f.logs.filter((m) => /works again/.test(m))).toHaveLength(1);
    // A second outage is a new streak and is reported again.
    f.chain.failBlockNumber = 2;
    await f.watcher.pass();
    await f.watcher.pass();
    expect(f.logs.filter((m) => /failed/.test(m))).toHaveLength(2);
  });

  test("each pass reads on from where the last one stopped, re-reading only the last two blocks", async () => {
    const f = fixture({ tasks: 1 });
    await f.watcher.pass();
    f.chain.mineBlocks(10n);
    await f.watcher.pass();
    f.chain.mineBlocks(10n);
    await f.watcher.pass();
    const start = 1_000n;
    expect(f.chain.escrowLogRequests).toEqual([
      [start - 1n, start],
      [start - 1n, start + 10n],
      [start + 9n, start + 20n],
    ]);
  });

  test("a long backlog is read in bounded spans over several passes", async () => {
    const f = fixture({ tasks: 1, maxSpan: 50n });
    await f.watcher.pass();
    f.chain.mineBlocks(30n);
    f.deliver(0); // block 1031
    f.chain.mineBlocks(90n);
    await f.watcher.pass();
    expect(f.synced).toEqual([f.taskIds[0]!]);
    await f.watcher.pass();
    await f.watcher.pass();
    expect(f.chain.escrowLogRequests.every(([a, b]) => b - a < 50n)).toBe(true);
    expect(f.chain.escrowLogRequests.at(-1)![1]).toBe(f.chain.head);
    expect(f.synced).toHaveLength(1);
  });

  test("a range the RPC refuses is split in halves until it fits", async () => {
    const f = fixture({ tasks: 1 });
    await f.watcher.pass();
    f.chain.maxLogSpan = 60n;
    f.chain.mineBlocks(100n);
    f.deliver(0);
    f.chain.mineBlocks(100n);
    f.chain.escrowLogRequests.length = 0;
    await f.watcher.pass();
    expect(f.synced).toEqual([f.taskIds[0]!]);
    const accepted = f.chain.escrowLogRequests.filter(([a, b]) => b - a + 1n <= 60n);
    expect(f.chain.escrowLogRequests.length).toBeGreaterThan(accepted.length);
    // The accepted pieces tile the range without a gap.
    const tiles = accepted.sort((x, y) => Number(x[0] - y[0]));
    expect(tiles[0]![0]).toBe(999n);
    expect(tiles.at(-1)![1]).toBe(f.chain.head);
    for (let i = 1; i < tiles.length; i++) expect(tiles[i]![0]).toBe(tiles[i - 1]![1] + 1n);
  });
});

describe("work per pass", () => {
  test("at most maxTasksPerPass tasks are synced per pass; the rest carry over", async () => {
    const f = fixture({ tasks: 5, maxTasksPerPass: 2 });
    await f.watcher.pass();
    for (let i = 0; i < 5; i++) f.deliver(i);
    await f.watcher.pass();
    expect(f.synced).toEqual(f.taskIds.slice(0, 2));
    await f.watcher.pass();
    expect(f.synced).toEqual(f.taskIds.slice(0, 4));
    await f.watcher.pass();
    expect(f.synced).toEqual(f.taskIds);
    await f.watcher.pass();
    expect(f.synced).toEqual(f.taskIds);
  });

  test("a task whose sync fails is retried on the next passes, a few times, and then left to the sweeper", async () => {
    let fail = true;
    const f = fixture({
      tasks: 1,
      syncTask: async () => {
        if (fail) throw new Error("rpc down");
      },
    });
    await f.watcher.pass();
    f.deliver(0);
    for (let i = 0; i < 5; i++) await f.watcher.pass();
    expect(f.synced).toHaveLength(3);
    expect(f.logs.filter((m) => /rpc down/.test(m))).toHaveLength(3);
    // A fresh event queues it again.
    fail = false;
    f.deliver(0);
    await f.watcher.pass();
    expect(f.synced).toHaveLength(4);
  });

  test("a pass that is still running is joined, never doubled", async () => {
    const gate = Promise.withResolvers<void>();
    const f = fixture({ tasks: 1, syncTask: () => gate.promise });
    await f.watcher.pass();
    f.deliver(0);
    const first = f.watcher.pass();
    const second = f.watcher.pass();
    expect(second).toBe(first);
    gate.resolve();
    await first;
    expect(f.synced).toHaveLength(1);
  });
});

describe("a change made only on chain", () => {
  test("a claim sent straight to the escrow becomes a released milestone within one watcher pass, no sweeper involved", async () => {
    const db = openDb(":memory:");
    const chain = new FakeChain(config, () => now, KEYS.relayer);
    const app = createApp({ webhookKey: TEST_WEBHOOK_KEY, db, chain, config, now: () => now });
    const taskId = "b000000000000001";
    const deadline = now + 86_400;
    const salt = randomHex(32);
    const id = agreementIdOf(config.escrow, config.chainId, {
      payer: requester,
      payee: worker,
      amount: 500_000n,
      deadline,
      termsHash: TERMS,
      salt,
      reviewWindow: REVIEW_SECONDS,
      arbiter: ARBITER,
      verifier: ZERO_ADDRESS,
    });
    seedTask(db, taskId, id);
    db.query("UPDATE tasks SET worker = ?2, worker_key = 'wk', approved_at = ?3, deadline_at = ?4 WHERE id = ?1").run(taskId, worker, now, deadline);
    db.query("UPDATE milestones SET salt = ?2, arbiter = ?3, verifier = ?4 WHERE task_id = ?1").run(taskId, salt, ARBITER, ZERO_ADDRESS);
    db.query("UPDATE tasks SET state = 'locking' WHERE id = ?1").run(taskId);
    db.query("UPDATE milestones SET status = 'locked', locked_at = ?2 WHERE task_id = ?1").run(taskId, now);
    db.query("UPDATE tasks SET state = 'working' WHERE id = ?1").run(taskId);
    lockOnChain(chain, id, deadline);

    const watcher = createEscrowWatcher({ db, chain, syncTask: (t) => app.syncTask(t) });
    const row = () => db.query<{ status: string; release_how: number | null; claim_tx: string | null }, [string]>("SELECT status, release_how, claim_tx FROM milestones WHERE task_id = ?").get(taskId)!;
    const state = () => db.query<{ state: string }, [string]>("SELECT state FROM tasks WHERE id = ?").get(taskId)!.state;

    await watcher.pass();
    chain.directDeliver(id, randomHex(32), worker);
    await watcher.pass();
    expect(row().status).toBe("delivered");

    now += REVIEW_SECONDS + 1;
    chain.directClaim(id);
    expect(row().status).toBe("delivered"); // the database knows nothing yet
    await watcher.pass();
    expect(row()).toMatchObject({ status: "released", release_how: 2 });
    expect(row().claim_tx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(state()).toBe("paid");
  });
});

describe("ESCROW_WATCH_INTERVAL_SECONDS", () => {
  const env = { RELAYER_PRIVATE_KEY: KEYS.relayer, ESCROW_ADDRESS: config.escrow, ARBITER_ADDRESS: ARBITER };
  test("defaults to 10, 0 turns the watcher off, anything else that is not a non-negative integer is refused", () => {
    expect(settingsFromEnv(env).escrowWatchIntervalSeconds).toBe(10);
    expect(settingsFromEnv({ ...env, ESCROW_WATCH_INTERVAL_SECONDS: "0" }).escrowWatchIntervalSeconds).toBe(0);
    expect(settingsFromEnv({ ...env, ESCROW_WATCH_INTERVAL_SECONDS: "3" }).escrowWatchIntervalSeconds).toBe(3);
    for (const bad of ["-1", "1.5", "soon"]) expect(() => settingsFromEnv({ ...env, ESCROW_WATCH_INTERVAL_SECONDS: bad })).toThrow(/ESCROW_WATCH_INTERVAL_SECONDS/);
  });
});
