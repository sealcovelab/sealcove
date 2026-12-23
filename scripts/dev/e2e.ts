/**
 * End-to-end check of the whole SeaLCove v2.1 stack: anvil (chain 4663) + MockUSDG + SealCoveEscrow v2.1 + mock ERC-8004
 * registries, the API as a child process, the SDK as requester / worker / arbiter / stranger, and the MCP server over stdio.
 *
 *   bun scripts/dev/e2e.ts
 *
 * Part A is the v1 flow (post → request → approve → x402 lock → sealed brief → deliver → release / refund, stats, MCP).
 * Part B is v2: review-window claim, dispute → arbiter split / full refund, dispute → expireDispute, release during a
 * dispute, returnToPayer, verifier auto-release, post-quantum boxes (and the v1 fallback), arbiter-only endpoints,
 * ERC-8004 reputation, public proof + metrics, and MCP for dispute + claim. Relayed signatures carry `validBefore` and release /
 * dispute are bound to the on-chain receipt: the API rejects bad deadlines and stale receipts (T4 below), and the final step
 * (scripts/dev/e2e-escrow.ts) drives the contract directly: two-step ownership, verifier / arbiter revocation, reassignArbiter,
 * expired and stale signatures, the 14-day ruling window.
 *
 * Exits non-zero on the first failure; always tears down anvil and the API. Chain time is warped (evm_increaseTime).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, getAddress, http, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  CHAIN_ID,
  ESCROW_ABI,
  FINAL_TASK_STATES,
  PAYMENT_REQUIRED_HEADER,
  REPUTATION_REGISTRY_ABI,
  Status,
  USDG,
  USDG_ABI,
  ZERO_ADDRESS,
  checkLockOffer,
  commitmentOf,
  keyBindingTypedData,
  decodePaymentRequired,
  formatUsdg,
  keyId,
  newSalt,
  openBoxAny,
  parseUsdg,
  receiptHashOf,
  releaseTypedData,
  robinhoodChain,
  seal,
  sha256Hex,
  termsHashOf,
  type Brief,
  type Hex,
  type PaymentRequirements,
  type PublicTask,
} from "@sealcove/core";
import { SealCoveClient, SealCoveError } from "@sealcove/sdk";
import { startDevChain, type DevChain } from "./dev-chain.ts";
import { escrowChecks } from "./e2e-escrow.ts";

/** A port nothing listens on right now (the OS picks it). */
function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

const ANVIL_PORT = Number(process.env.E2E_ANVIL_PORT ?? freePort());
const API_PORT = Number(process.env.E2E_API_PORT ?? freePort());
const BASE = `http://127.0.0.1:${API_PORT}`;
const ROOT = join(import.meta.dir, "..", "..");
const V2 = "sealcove-seal:v2|";
const V1 = "sealcove-seal:v1|";

const SPEC = [
  "# Compare three open-source vector databases",
  "",
  "Benchmark ingest and query latency for 1M 768-d vectors on one 8-core box.",
  "Report p50/p95 query latency, recall@10 and memory, with the scripts used.",
].join("\n");

const passed: string[] = [];
function check(cond: unknown, what: string): asserts cond {
  if (!cond) throw new Error(`FAIL: ${what}`);
  passed.push(what);
  console.log(`  ok  ${what}`);
}
function eq<T>(got: T, want: T, what: string): void {
  if (got !== want) throw new Error(`FAIL: ${what}: got ${String(got)}, want ${String(want)}`);
  passed.push(what);
  console.log(`  ok  ${what}`);
}
async function rejects(p: Promise<unknown> | (() => unknown), match: RegExp, what: string): Promise<unknown> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!match.test(msg)) throw new Error(`FAIL: ${what}: rejected with unexpected error: ${msg}`);
    passed.push(what);
    console.log(`  ok  ${what}  (${msg.slice(0, 90)})`);
    return e;
  }
  throw new Error(`FAIL: ${what}: did not reject`);
}
const step = (s: string) => console.log(`\n▸ ${s}`);
/** MCP tools wrap text written by other parties in <untrusted-data>…</untrusted-data>; tests compare the content. */
const unwrap = (s?: string): string | undefined => s?.replace(/^<untrusted-data>/, "").replace(/<\/untrusted-data>$/, "");

// Held in an object so teardown in `finally` sees what main() started.
const live: { chain: DevChain | null; api: Bun.Subprocess<"ignore", "pipe", "pipe"> | null; mcp: Client[] } = { chain: null, api: null, mcp: [] };
const apiLog: string[] = [];
const dbDir = mkdtempSync(join(tmpdir(), "sealcove-e2e-"));

async function pump(stream: ReadableStream<Uint8Array>): Promise<void> {
  const dec = new TextDecoder();
  for await (const chunk of stream) apiLog.push(dec.decode(chunk));
}

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(live.chain!.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/** Moves chain time forward (anvil only). */
async function advance(seconds: number): Promise<void> {
  await rpc("evm_increaseTime", [seconds]);
  await rpc("evm_mine");
}

/** Raw HTTP against the API (for checks the SDK deliberately cannot make). */
async function raw(method: string, path: string, o: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...o.headers };
  if (o.body !== undefined) headers["content-type"] = "application/json";
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  const res = await fetch(BASE + path, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // plain text (Prometheus)
  }
  return { status: res.status, data, text };
}

async function startApi(c: DevChain): Promise<void> {
  const api = (live.api = Bun.spawn(["bun", "api/src/main.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...c.env,
      PORT: String(API_PORT),
      DB_PATH: join(dbDir, "sealcove.db"),
      RPC_URL: c.rpcUrl,
      CHAIN_ID: String(CHAIN_ID),
      ESCROW_ADDRESS: c.escrow,
      USDG_ADDRESS: c.usdg,
      RELAYER_PRIVATE_KEY: c.keys[9]!,
      // The e2e drives one IP and a handful of wallets through hundreds of actions; the rate limits have their own tests (api/test).
      ...Object.fromEntries(["RATE_AUTH_PER_MIN", "RATE_WRITE_IP_PER_MIN", "RATE_WRITE_WALLET_PER_MIN", "TASKS_PER_HOUR_IP", "TASKS_PER_DAY_WALLET", "REQUESTS_PER_DAY_WALLET", "RELAY_TXS_PER_DAY_WALLET", "RELAY_TXS_PER_HOUR_WALLET", "RATE_SYNC_IP_PER_MIN", "RATE_HEAVY_READ_IP_PER_MIN"].map((k) => [k, "1000000"] as [string, string]).concat([["SYNC_MIN_INTERVAL_SECONDS", "0"]])),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  }));
  void pump(api.stdout);
  void pump(api.stderr);
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    if (api.exitCode !== null) throw new Error(`API exited with code ${api.exitCode}`);
    try {
      const res = await fetch(`${BASE}/api/config`);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await Bun.sleep(150);
  }
  throw new Error("API did not answer /api/config within 30s");
}

// The MCP server remembers counterparty keys in a file; keep those out of the real ~/.sealcove.
const MCP_PIN_DIR = mkdtempSync(join(tmpdir(), "sealcove-e2e-pins-"));

function mcpEnv(key: Hex, c: DevChain): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    SEALCOVE_KEY_PIN_FILE: join(MCP_PIN_DIR, `${key.slice(2, 10)}.json`),
    SEALCOVE_PRIVATE_KEY: key,
    SEALCOVE_URL: BASE,
    SEALCOVE_RPC_URL: c.rpcUrl,
    SEALCOVE_ESCROW: c.escrow,
    SEALCOVE_USDG: c.usdg,
    SEALCOVE_ARBITER: c.arbiter.address,
    SEALCOVE_VERIFIER: c.verifier.address,
  };
}

async function startMcp(key: Hex, c: DevChain): Promise<Client> {
  const client = new Client({ name: "sealcove-e2e", version: "0.4.0" });
  await client.connect(
    new StdioClientTransport({ command: "bun", args: [join(ROOT, "packages/mcp/src/index.ts")], cwd: ROOT, env: mcpEnv(key, c), stderr: "pipe" }),
  );
  live.mcp.push(client);
  return client;
}

async function callTool<T = Record<string, unknown>>(client: Client, key: Hex, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as { type: string; text: string }[];
  const text = content.map((c) => c.text).join("");
  if (text.toLowerCase().includes(key.slice(2).toLowerCase())) throw new Error(`FAIL: ${name} output leaks the private key`);
  if (res.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text) as T;
}

async function main(): Promise<void> {
  step(`dev chain on :${ANVIL_PORT}`);
  const c = (live.chain = await startDevChain({ port: ANVIL_PORT }));
  console.log(`  escrow ${c.escrow}  usdg ${c.usdg}  arbiter ${c.arbiter.address}  verifier ${c.verifier.address}`);

  step(`API on :${API_PORT}`);
  await startApi(c);

  const chain = robinhoodChain(c.rpcUrl);
  const pub = createPublicClient({ chain, transport: http(c.rpcUrl) });
  const balance = (a: Address) => pub.readContract({ address: c.usdg, abi: USDG_ABI, functionName: "balanceOf", args: [a] });
  /** On-chain agreement status (Status enum) of a milestone's agreement id. */
  const chainStatus = async (agreementId: Hex): Promise<number> =>
    (await pub.readContract({ address: c.escrow, abi: ESCROW_ABI, functionName: "agreements", args: [agreementId] }))[4];
  const expect = { escrow: c.escrow, usdg: c.usdg, chainId: CHAIN_ID, arbiter: c.arbiter.address, verifier: c.verifier.address };
  const mk = (key: Hex) => new SealCoveClient({ baseUrl: BASE, account: privateKeyToAccount(key), rpcUrl: c.rpcUrl, expect });
  const requester = mk(c.keys[1]!);
  const worker = mk(c.keys[2]!);
  const stranger = mk(c.keys[3]!);
  const requester2 = mk(c.keys[0]!); // a second requester: the API allows 5 active tasks per wallet
  const legacyWorker = mk(c.keys[4]!);
  const legacyRequester = mk(c.keys[5]!);
  const arbiter = mk(c.arbiter.key);
  const R = requester.address;
  const W = worker.address;

  const cfg = await requester.config();
  eq(getAddress(cfg.escrow), c.escrow, "config escrow is the deployed escrow");
  eq(getAddress(cfg.usdg.address), c.usdg, "config usdg is the deployed MockUSDG");
  eq(cfg.chainId, CHAIN_ID, "config chainId 4663");
  eq(getAddress(cfg.arbiter), c.arbiter.address, "config arbiter is the escrow's arbiter");
  eq(cfg.verifier && getAddress(cfg.verifier), c.verifier.address, "config verifier is the escrow's verifier");
  eq(cfg.arbiterKey, null, "arbiter has not registered keys yet");
  eq(cfg.reviewWindowDefaultHours, 72, "config default review window 72 h");
  eq(cfg.arbiterTimeoutDays, 14, "config arbiter timeout 14 days");
  await rejects(
    () => new SealCoveClient({ baseUrl: BASE, account: requester.account }),
    /trustServerConfig/,
    "SDK refuses to run without pins unless trustServerConfig is set",
  );
  // @ts-expect-error `arbiter` is a required pin
  await rejects(() => new SealCoveClient({ baseUrl: BASE, account: requester.account, expect: { escrow: c.escrow, usdg: c.usdg, chainId: CHAIN_ID } }), /arbiter/, "SDK refuses pins without an arbiter");

  // ============================================================ PART A: the v1 flow on the v2 stack
  // ------------------------------------------------------------ task 1
  step("task 1: post, request, approve");
  const { task: t1, attestSecret: s1 } = await requester.postTask({
    summary: "Benchmark three open-source vector databases",
    category: "research",
    spec: SPEC,
    acceptance: "Scripts run end to end; numbers reproducible within 10%.",
    verifier: { kind: "manual", ref: "requester reruns the scripts" },
    milestones: [
      { title: "Harness + first database", amountUsdg: "3" },
      { title: "Remaining databases + report", amountUsdg: "2" },
    ],
    deadlineHours: 24,
  });
  eq(t1.state, "open", "task 1 is open");
  eq(t1.bountyUsdg, "5", "task 1 bounty 5 USDG");
  eq(t1.reviewWindowHours, 72, "task 1 review window defaults to 72 h");
  eq(t1.autoRelease, false, "task 1 has no auto-release");
  eq(s1, null, "no attest secret without autoRelease");
  eq(t1.termsHash.toLowerCase(), termsHashOf(t1.commitment).toLowerCase(), "termsHash = termsHashOf(commitment)");
  check(!JSON.stringify(t1).includes("vector databases on one"), "public task does not contain the sealed spec");
  check(t1.requesterKeyPq && t1.requesterKeyPq.length === 2 + 2432, "public task carries the requester's 1216-byte X-Wing key");
  eq(keyId(t1.requesterKeyPq!), (await requester.getTask(t1.id)).boxes.find((b) => b.kind === "brief-requester")!.to, "requester brief box is sealed to the PQ key id");

  const open = await worker.listOpen();
  check(open.some((t) => t.id === t1.id), "worker sees task 1 in the open list");
  await worker.requestTask(t1.id, "I run vector DB benchmarks weekly; harness ready in a day.");
  await rejects(worker.openBrief(t1.id), /no brief is sealed to you/, "applicant cannot open the brief before approval");
  await rejects(worker.approve(t1.id, W), /only the requester/, "worker cannot approve");

  const d1 = await requester.getTask(t1.id);
  const req1 = d1.requests.find((r) => getAddress(r.worker) === W);
  check(req1, "requester sees the worker's request");
  eq(req1!.workerKeyPq, (await worker.sealingKeys()).pq.publicKey, "request publishes the worker's PQ key");
  const approved = await requester.approve(t1.id, W);
  eq(approved.state, "locking", "task 1 locking after approval");
  eq(approved.worker && getAddress(approved.worker), W, "task 1 worker is #2");
  eq(approved.workerKeyPq, (await worker.sealingKeys()).pq.publicKey, "task 1 records the worker's PQ key");

  step("task 1: lock both milestones via x402");
  const r0 = await balance(R);
  const e0 = await balance(c.escrow);
  const locked = await requester.lockAll(t1.id);
  eq(locked.state, "working", "task 1 working after lockAll");
  check(locked.milestones.every((m) => m.status === "locked" && m.lockTx), "both milestones locked with lock txs");
  eq((await balance(c.escrow)) - e0, parseUsdg("5"), "escrow USDG +5");
  eq(r0 - (await balance(R)), parseUsdg("5"), "requester USDG −5");
  const ag0 = await pub.readContract({ address: c.escrow, abi: ESCROW_ABI, functionName: "agreements", args: [locked.milestones[0]!.agreementId!] });
  eq(getAddress(ag0[9]), c.arbiter.address, "on-chain agreement carries the arbiter");
  eq(ag0[6], 72 * 3600, "on-chain agreement carries a 72 h review window");
  eq(getAddress(ag0[10]), ZERO_ADDRESS, "on-chain agreement has no verifier (no auto-release)");

  step("task 1: worker opens the brief and delivers");
  const brief = await worker.openBrief(t1.id);
  eq(brief.spec, SPEC, "worker opened the exact sealed spec (commitment checked)");
  eq(brief.milestones[1]!.title, "Remaining databases + report", "brief carries the private milestone titles");
  eq(brief.reviewWindowHours, 72, "brief commits to the review window");

  const wd = await worker.getTask(t1.id);
  eq(wd.role, "worker", "worker role on task 1");
  check(!wd.boxes.some((b) => b.kind === "brief-requester"), "worker is not served the requester's brief box");
  const rd = await requester.getTask(t1.id);
  const reqBox = rd.boxes.find((b) => b.kind === "brief-requester")!;
  const workerBriefBox = wd.boxes.find((b) => b.kind === "brief-worker")!;
  check(reqBox.box.startsWith(V2) && workerBriefBox.box.startsWith(V2), "both briefs are post-quantum (v2) boxes");
  const wKeys = await worker.sealingKeys();
  await rejects(() => openBoxAny(reqBox.box, wKeys), /different key/, "worker cannot open the requester-only brief box");
  await rejects(stranger.openBrief(t1.id), /no brief is sealed to you/, "stranger cannot open the brief");

  const report0 = "# Harness\n\nqdrant p50 3.1ms p95 7.9ms recall@10 0.97\n";
  const reportUrl = "https://example.org/sealcove-e2e/report.pdf";
  const reportSha = sha256Hex("pretend this is the linked PDF");
  await rejects(worker.deliver(t1.id, 5, { notes: "x", artifacts: [] }), /no milestone 5/, "deliver to a missing milestone is refused");
  await rejects(requester.deliver(t1.id, 0, { notes: "x", artifacts: [] }), /only the assigned worker/, "requester cannot deliver");
  await worker.deliver(t1.id, 0, {
    notes: "Harness and first database done. Run `make bench`.",
    artifacts: [{ name: "harness.md", mime: "text/markdown", text: report0 }],
  });
  const delivered = await worker.deliver(t1.id, 1, {
    notes: "All three databases benchmarked.",
    note: "Report + scripts delivered",
    artifacts: [
      { name: "bench.sh", mime: "text/x-shellscript", text: "#!/bin/sh\nmake bench\n" },
      { name: "report.pdf", mime: "application/pdf", url: reportUrl, sha256: reportSha },
    ],
  });
  check(delivered.milestones.every((m) => m.status === "delivered" && m.receipt), "both milestones delivered with receipts");
  check(delivered.milestones.every((m) => m.deliveredTx && m.reviewEndsAt), "deliveries carry a tx and a review deadline");
  eq(delivered.milestones[0]!.receipt!.verifier?.kind, "manual", "receipt carries the brief's verifier");
  eq(delivered.milestones[1]!.receipt!.note, "Report + scripts delivered", "receipt note is public");
  eq(await chainStatus(delivered.milestones[0]!.agreementId!), Status.Delivered, "chain: milestone 0 is Delivered");

  const wd2 = await worker.getTask(t1.id);
  const myDelivery = wd2.boxes.find((b) => b.kind === "delivery");
  if (myDelivery) await rejects(() => openBoxAny(myDelivery.box, wKeys), /different key/, "worker cannot open delivery boxes sealed to the requester");

  step("task 1: requester opens deliveries and releases milestone 0");
  const opened = await requester.openDeliveries(t1.id);
  eq(opened.filter((d) => d.current).length, 2, "two current deliveries, artifactHash verified against receipts");
  check(opened.every((d) => d.boxVersion === 2), "deliveries are post-quantum (v2) boxes");
  const m0 = opened.find((d) => d.milestone === 0 && d.current)!;
  eq(new TextDecoder().decode(Uint8Array.from(atob(m0.delivery.artifacts[0]!.dataB64!), (ch) => ch.charCodeAt(0))), report0, "artifact content round-trips");
  eq(opened.find((d) => d.milestone === 1)!.delivery.artifacts[1]!.sha256, reportSha, "url artifact keeps its sha256");

  await rejects(worker.release(t1.id, 0), /only the requester/, "worker cannot release");
  await rejects(
    worker.deliver(t1.id, 0, { notes: "Harness and first database done. Run `make bench`.", artifacts: [{ name: "harness.md", mime: "text/markdown", text: report0 }] }),
    /identical/,
    "redelivering the same receipt is refused (the escrow accepts each receipt hash once)",
  );
  const w0 = await balance(W);
  const rel0 = await requester.release(t1.id, 0);
  eq(rel0.milestones[0]!.status, "released", "milestone 0 released");
  eq(rel0.milestones[0]!.releaseHow, 1, "release by the payer's signature is how=1");
  check(rel0.milestones[0]!.releaseTx, "milestone 0 has a release tx");
  eq((await balance(W)) - w0, parseUsdg("3"), "worker USDG +3");

  // ------------------------------------------------------------ task 2
  step("task 2: lock offer guards, then lock 1 milestone");
  const { task: t2 } = await requester.postTask({
    summary: "Write a migration script for a Postgres schema",
    category: "code",
    spec: "Migrate users.email to citext with zero downtime.",
    acceptance: "Runs on a copy of prod without locking writes > 1s.",
    verifier: { kind: "test", ref: "pytest tests/test_migration.py" },
    milestones: [{ title: "Script", amountUsdg: "1" }],
    deadlineHours: 1,
  });
  await worker.requestTask(t2.id, "Done this for three SaaS schemas.");
  await requester.approve(t2.id, W);
  const t2d = (await requester.getTask(t2.id)).task;

  // Fetch the server's real 402 offer and run the client-side guard on it, untouched and tampered.
  const { token } = await requester.signIn();
  const res402 = await fetch(`${BASE}/api/tasks/${t2.id}/milestones/0/lock`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
  eq(res402.status, 402, "lock without payment returns 402");
  const headerOffer = decodePaymentRequired(res402.headers.get(PAYMENT_REQUIRED_HEADER)!);
  const bodyOffer = (await res402.json()) as { accepts: PaymentRequirements[] };
  const offer = bodyOffer.accepts[0]!;
  eq(JSON.stringify(headerOffer.accepts[0]), JSON.stringify(offer), "PAYMENT-REQUIRED header matches the 402 body");
  eq(offer.extra.agreement.reviewWindow, 72 * 3600, "offer carries the 72 h review window");
  eq(getAddress(offer.extra.agreement.arbiter), c.arbiter.address, "offer names the arbiter");
  eq(getAddress(offer.extra.agreement.verifier), ZERO_ADDRESS, "offer has no verifier without autoRelease");
  const lockExpect = {
    chainId: CHAIN_ID,
    escrow: c.escrow,
    usdg: { address: c.usdg, name: USDG.name, version: USDG.version },
    payer: R,
    payee: W,
    amountAtomic: parseUsdg("1"),
    termsHash: termsHashOf(t2d.commitment),
    capAtomic: parseUsdg("50"),
    minDeadline: t2d.deadlineAt! - 60,
    maxDeadline: t2d.deadlineAt! + 60,
    reviewWindowHours: 72,
    autoRelease: false,
    arbiter: c.arbiter.address,
    verifier: null,
  };
  check(checkLockOffer(offer, lockExpect).id, "untampered offer passes checkLockOffer");
  const tamper = (f: (o: PaymentRequirements) => void): PaymentRequirements => {
    const o = structuredClone(offer);
    f(o);
    return o;
  };
  await rejects(() => checkLockOffer(tamper((o) => (o.extra.agreement.payee = stranger.address)), lockExpect), /payee/, "offer with tampered payee is rejected");
  await rejects(() => checkLockOffer(tamper((o) => (o.payTo = stranger.address)), lockExpect), /payTo/, "offer with tampered payTo is rejected");
  await rejects(
    () => checkLockOffer(tamper((o) => ((o.amount = "2000000"), (o.extra.agreement.amount = "2000000"))), lockExpect),
    /amount/,
    "offer with tampered amount is rejected",
  );
  await rejects(
    () => checkLockOffer(tamper((o) => (o.extra.agreement.salt = `0x${"11".repeat(32)}`)), lockExpect),
    /agreement id/,
    "offer whose id does not match its fields is rejected",
  );
  await rejects(() => checkLockOffer(tamper((o) => (o.extra.agreement.arbiter = stranger.address)), lockExpect), /arbiter/, "offer naming another arbiter is rejected");
  await rejects(() => checkLockOffer(tamper((o) => (o.extra.agreement.reviewWindow = 3600)), lockExpect), /reviewWindow/, "offer with a shorter review window is rejected");
  await rejects(
    () => checkLockOffer(tamper((o) => (o.extra.agreement.verifier = stranger.address)), lockExpect),
    /verifier/,
    "offer with a verifier on a task without autoRelease is rejected",
  );
  await rejects(() => checkLockOffer(offer, { ...lockExpect, arbiter: stranger.address }), /arbiter/, "a client pinned to another arbiter rejects the real offer");
  const wrongPin = new SealCoveClient({ baseUrl: BASE, account: requester.account, expect: { ...expect, escrow: stranger.address } });
  const rBefore2 = await balance(R);
  await rejects(wrongPin.lockMilestone(t2.id, 0), /payTo/, "SDK with a different pinned escrow refuses to sign the lock");
  const wrongArbiterPin = new SealCoveClient({ baseUrl: BASE, account: requester.account, expect: { ...expect, arbiter: stranger.address } });
  await rejects(wrongArbiterPin.lockMilestone(t2.id, 0), /arbiter/, "SDK with a different pinned arbiter refuses to sign the lock");
  const capped = new SealCoveClient({ baseUrl: BASE, account: requester.account, expect, maxLockUsdg: "0.5" });
  await rejects(capped.lockMilestone(t2.id, 0), /amount/, "SDK refuses a lock above maxLockUsdg");
  eq(await balance(R), rBefore2, "no USDG moved by rejected locks");

  const lock2 = await requester.lockMilestone(t2.id, 0);
  eq(lock2.task.state, "working", "task 2 working");
  check(lock2.payment?.success && lock2.payment.transaction, "PAYMENT-RESPONSE reports the settled lock tx");
  eq(rBefore2 - (await balance(R)), parseUsdg("1"), "requester USDG −1 for task 2");

  // ------------------------------------------------------------ MCP
  step("MCP server over stdio");
  const { task: t3 } = await requester.postTask({
    summary: "Summarize the last 30 days of a public GitHub repo's issues",
    category: "research",
    spec: "Cluster issues by theme, list the top 5 with links.",
    acceptance: "Markdown report, ≤ 2 pages.",
    verifier: null,
    milestones: [{ title: "Report", amountUsdg: "1" }],
    deadlineHours: 48,
  });
  const wKeyHex = c.keys[2]!;
  const rKeyHex = c.keys[1]!;
  const wm = await startMcp(wKeyHex, c);
  const tools = (await wm.listTools()).tools.map((t) => t.name);
  eq(tools.length, 30, "MCP exposes 30 tools");
  for (const t of ["sealcove_dispute", "sealcove_respond", "sealcove_claim", "sealcove_expire_dispute", "sealcove_attest", "sealcove_arbiter_register_keys", "sealcove_arbiter_cases", "sealcove_arbiter_resolve"]) {
    check(tools.includes(t), `MCP has ${t}`);
  }
  const status = await callTool<{ address: string; escrowPinned: boolean; serverMatchesPins: boolean; maxLockUsdgPerTask: string; usdgBalance?: string; isArbiter: boolean; arbiter: string }>(wm, wKeyHex, "sealcove_status");
  eq(getAddress(status.address), W, "sealcove_status reports the worker address");
  eq(status.escrowPinned, true, "sealcove_status: escrow pinned");
  eq(status.serverMatchesPins, true, "sealcove_status: server config matches pins");
  eq(status.maxLockUsdgPerTask, "5", "sealcove_status: default max lock 5 USDG");
  eq(status.isArbiter, false, "sealcove_status: worker is not the arbiter");
  eq(getAddress(status.arbiter), c.arbiter.address, "sealcove_status shows the pinned arbiter");
  check(typeof status.usdgBalance === "string", "sealcove_status reports a USDG balance");
  const listed = await callTool<{ tasks: { id: string }[] }>(wm, wKeyHex, "sealcove_list_open_tasks");
  check(listed.tasks.some((t) => t.id === t3.id), "sealcove_list_open_tasks lists task 3");
  await callTool(wm, wKeyHex, "sealcove_request_task", { id: t3.id, pitch: "Via MCP." });
  const recMcp = await callTool<{ usdgEarned: string }>(wm, wKeyHex, "sealcove_agent_record", {});
  eq(recMcp.usdgEarned, "3", "sealcove_agent_record shows 3 USDG earned so far");

  const rm = await startMcp(rKeyHex, c);
  const summary = await callTool<{ confirmId: string; totalToLockUsdg: string; payee: string; escrow: string }>(rm, rKeyHex, "sealcove_approve_and_lock", { id: t3.id, worker: W });
  check(typeof summary.confirmId === "string", "approve_and_lock first call returns a confirmId");
  eq(summary.totalToLockUsdg, "1", "approve_and_lock summary shows 1 USDG");
  eq(getAddress(summary.payee), W, "approve_and_lock summary shows the payee");
  eq(getAddress(summary.escrow), c.escrow, "approve_and_lock summary shows the pinned escrow");
  eq((await requester.getTask(t3.id)).task.state, "open", "nothing happens before confirmation");
  const r3 = await balance(R);
  const done = await callTool<{ state: string }>(rm, rKeyHex, "sealcove_approve_and_lock", { id: t3.id, confirmId: summary.confirmId });
  eq(done.state, "working", "approve_and_lock confirmed: task 3 working");
  eq(r3 - (await balance(R)), parseUsdg("1"), "approve_and_lock moved exactly 1 USDG");
  await rejects(
    callTool(rm, rKeyHex, "sealcove_approve_and_lock", { id: t3.id, confirmId: summary.confirmId }),
    /unknown confirmId/,
    "confirmId is single use",
  );
  const briefMcp = await callTool<{ spec: string; reviewWindowHours: number; autoRelease: boolean }>(wm, wKeyHex, "sealcove_open_brief", { id: t3.id });
  eq(unwrap(briefMcp.spec), "Cluster issues by theme, list the top 5 with links.", "sealcove_open_brief returns the sealed spec");
  check(briefMcp.spec.startsWith("<untrusted-data>") && briefMcp.spec.endsWith("</untrusted-data>"), "sealcove_open_brief wraps the brief as untrusted data");
  eq(briefMcp.reviewWindowHours, 72, "sealcove_open_brief shows the review window");
  await callTool(wm, wKeyHex, "sealcove_deliver", {
    id: t3.id,
    milestone: 0,
    notes: "Report attached.",
    artifacts: [{ name: "report.md", mime: "text/markdown", text: "# Top themes\n1. Build failures\n" }],
  });
  const delMcp = await callTool<{ deliveries: { artifacts: { text?: string }[] }[] }>(rm, rKeyHex, "sealcove_open_deliveries", { id: t3.id });
  eq(unwrap(delMcp.deliveries[0]?.artifacts[0]?.text), "# Top themes\n1. Build failures\n", "sealcove_open_deliveries shows the artifact");
  const relSummary = await callTool<{ amountUsdg: string; confirmId: string }>(rm, rKeyHex, "sealcove_release", { id: t3.id, milestone: 0 });
  eq(relSummary.amountUsdg, "1", "release summary shows 1 USDG");
  const w3 = await balance(W);
  const relDone = await callTool<{ taskState: string }>(rm, rKeyHex, "sealcove_release", { id: t3.id, milestone: 0, confirmId: relSummary.confirmId });
  eq(relDone.taskState, "paid", "sealcove_release confirmed: task 3 paid");
  eq((await balance(W)) - w3, parseUsdg("1"), "worker USDG +1 via MCP release");

  step("an unknown wallet has an empty record");
  const unknown = await stranger.agent(privateKeyToAccount(c.keys[4]!).address);
  eq(unknown.usdgEarned, "0", "unknown wallet has a zero record");

  // ============================================================ PART B: protocol v2
  // helpers -------------------------------------------------------
  /** Posts, requests, approves and locks every milestone; returns the locked task. */
  async function lockedTask(
    summary: string,
    amounts: string[],
    o: { by?: SealCoveClient; worker?: SealCoveClient; reviewWindowHours?: number; autoRelease?: boolean; agentId?: string; deadlineHours?: number } = {},
  ) {
    const by = o.by ?? requester;
    const wk = o.worker ?? worker;
    const { task, attestSecret } = await by.postTask({
      summary,
      category: "other",
      spec: `Private spec for: ${summary}`,
      acceptance: "As agreed.",
      verifier: null,
      milestones: amounts.map((amountUsdg, i) => ({ title: `m${i}`, amountUsdg })),
      deadlineHours: o.deadlineHours ?? 720,
      reviewWindowHours: o.reviewWindowHours,
      autoRelease: o.autoRelease,
    });
    await wk.requestTask(task.id, "e2e worker", o.agentId ? { agentId: o.agentId } : {});
    await by.approve(task.id, wk.address);
    const lockedT = await by.lockAll(task.id);
    return { task: lockedT, id: task.id, attestSecret };
  }
  const note = (n: number) => ({ notes: `delivery ${n}`, note: `receipt ${n}`, artifacts: [{ name: `out${n}.md`, mime: "text/markdown", text: `# result ${n}\n` }] });

  step("arbiter: register keys (MCP) and the arbiter-only endpoints");
  const am = await startMcp(c.arbiter.key, c);
  const reg = await callTool<{ registered: boolean; keyPqId: string }>(am, c.arbiter.key, "sealcove_arbiter_register_keys");
  eq(reg.registered, true, "arbiter registers its sealing keys through MCP");
  const cfg2 = await stranger.config().then(async () => (await raw("GET", "/api/config")).data as typeof cfg);
  const arbKeys = await arbiter.sealingKeys();
  eq(cfg2.arbiterKey, arbKeys.x25519.pub, "config now serves the arbiter's X25519 key");
  eq(cfg2.arbiterKeyPq, arbKeys.pq.publicKey, "config now serves the arbiter's X-Wing key");
  eq(reg.keyPqId, keyId(arbKeys.pq.publicKey), "MCP reports the id of the published PQ key");
  const sToken = (await stranger.signIn()).token;
  const rToken = (await requester.signIn()).token;
  await rejects(stranger.registerArbiterKeys(), /^403/, "a stranger cannot register arbiter keys");
  await rejects(stranger.arbiterCases(), /^403/, "a stranger cannot list arbiter cases");
  await rejects(requester.arbiterCases(), /^403/, "a requester cannot list arbiter cases");
  eq((await raw("GET", "/api/arbiter/cases")).status, 401, "arbiter cases need a session (401)");
  eq((await raw("POST", "/api/arbiter/key", { token: sToken, body: { key: arbKeys.x25519.pub, keyPq: arbKeys.pq.publicKey } })).status, 403, "arbiter key endpoint refuses non-arbiter (403)");
  eq((await arbiter.arbiterCases()).length, 0, "the arbiter starts with no cases");
  await rejects(callTool(wm, wKeyHex, "sealcove_arbiter_cases"), /403/, "MCP arbiter_cases is refused for a non-arbiter wallet");

  step("v2 setup: tasks to settle in different ways");
  // Delivered with a 1 h review window; settled after the window by claim (SDK and MCP).
  const T4 = await lockedTask("Claim path via SDK", ["1"], { by: requester2, reviewWindowHours: 1 });
  const T5 = await lockedTask("Claim path via MCP", ["1"], { by: requester2, reviewWindowHours: 1 });
  eq(T4.task.reviewWindowHours, 1, "review window of 1 h is accepted (minimum)");
  await rejects(requester2.postTask({ summary: "x", category: "other", spec: "x", acceptance: "", milestones: [{ title: "a", amountUsdg: "1" }], deadlineHours: 24, reviewWindowHours: 0 }), /reviewWindowHours/, "a 0 h review window is refused");
  const rawBad = await raw("POST", "/api/tasks", { token: rToken, body: { summary: "x", category: "other", milestones: [{ amountUsdg: "1" }], deadlineHours: 24, reviewWindowHours: 400, commitment: `0x${"00".repeat(32)}`, requesterKey: `0x${"00".repeat(32)}`, box: "x" } });
  eq(rawBad.status, 400, "the API refuses a review window above 336 h (400)");
  // Dispute that will time out (expireDispute after 14 days).
  const T12 = await lockedTask("Dispute that times out", ["1"], { by: requester2 });
  await worker.deliver(T12.id, 0, note(12));
  const d12 = await requester2.dispute(T12.id, 0, { reason: "The arbiter never rules on this one." });
  eq(d12.milestones[0]!.status, "disputed", "T12 disputed");
  eq(await chainStatus(d12.milestones[0]!.agreementId!), Status.Disputed, "chain: T12 is Disputed");
  eq(d12.milestones[0]!.dispute!.expiresAt - d12.milestones[0]!.dispute!.openedAt, 14 * 86400, "dispute expires 14 days after it opened");

  await worker.deliver(T4.id, 0, note(4));
  await worker.deliver(T5.id, 0, note(5));
  const t4a = (await stranger.getTask(T4.id)).task.milestones[0]!;
  check(t4a.status === "delivered" && t4a.reviewEndsAt, "T4 delivered with a review deadline");
  await rejects(stranger.claim(T4.id, 0), /^409|review/i, "claim during the review window is refused");
  await rejects(requester.dispute(T4.id, 0, { reason: "not mine" }), /only the requester/, "only the requester can dispute");
  await rejects(worker.respond(T4.id, 0, { notes: "nothing to answer" }), /not disputed/, "respond is refused while nothing is disputed");
  {
    // Relay deadlines and receipt binding, checked on the API wire (T4 stays delivered and is claimed later).
    const r2Token = (await requester2.signIn()).token;
    const r2 = privateKeyToAccount(c.keys[0]!);
    const m4 = t4a;
    const releaseUrl = `/api/tasks/${T4.id}/milestones/0/release`;
    const now = (await pub.getBlock()).timestamp;
    const signRelease = (receiptHash: Hex, validBefore: bigint) =>
      r2.signTypedData(releaseTypedData(CHAIN_ID, c.escrow, m4.agreementId as Hex, W, receiptHash, validBefore));
    const current = receiptHashOf(m4.receipt!);
    const okDeadline = now + 3600n;
    const post = async (signature: Hex, validBefore: unknown) => raw("POST", releaseUrl, { token: r2Token, body: { signature, validBefore } });
    eq((await post(await signRelease(current, okDeadline), "not a number")).status, 422, "a release with a non-numeric validBefore is refused (422)");
    eq((await post(await signRelease(current, now + 30n), (now + 30n).toString())).status, 422, "a release that expires within two minutes is refused (422)");
    eq((await post(await signRelease(current, now + 30n * 86_400n), (now + 30n * 86_400n).toString())).status, 422, "a release valid for more than 7 days is refused (422)");
    eq((await post(await signRelease(`0x${"00".repeat(32)}`, okDeadline), okDeadline.toString())).status, 422, "a release signed before the delivery (stale receipt hash) is refused (422)");
    eq((await post(await signRelease(current, okDeadline), (okDeadline + 1n).toString())).status, 422, "a release whose validBefore differs from the signed one is refused (422)");
    eq((await requester2.getTask(T4.id)).task.milestones[0]!.status, "delivered", "T4 is untouched by the refused releases");
    eq(await chainStatus(m4.agreementId!), Status.Delivered, "chain: T4 is still Delivered");
  }

  // ---- split by the arbiter ------------------------------------------------------------------
  step("dispute → worker responds → arbiter splits");
  const T6 = await lockedTask("Dispute resolved by split", ["2"]);
  await worker.deliver(T6.id, 0, note(6));
  const reason6 = "The benchmark numbers are not reproducible, secret-reason-6";
  await rejects(requester.dispute(T6.id, 0, { reason: "" }), /reason/, "a dispute needs a reason");
  const pre6 = { r: await balance(R), w: await balance(W), e: await balance(c.escrow) };
  const disputed6 = await requester.dispute(T6.id, 0, { reason: reason6 });
  const m6 = disputed6.milestones[0]!;
  eq(m6.status, "disputed", "T6 disputed");
  check(m6.disputeTx && m6.dispute, "dispute has a tx and a dispute record");
  eq(m6.dispute!.evidence, 1, "one evidence box on file after the dispute");
  eq(await chainStatus(m6.agreementId!), Status.Disputed, "chain: T6 is Disputed");
  check(!JSON.stringify(disputed6).includes("secret-reason-6"), "the public task does not contain the dispute reason");
  eq(await balance(c.escrow), pre6.e, "escrow still holds the disputed 2 USDG");
  await rejects(stranger.dispute(T6.id, 0, { reason: "late" }), /only the requester/, "a stranger cannot dispute");
  await rejects(requester.dispute(T6.id, 0, { reason: "again" }), /only a delivered|disputed/, "a milestone cannot be disputed twice");
  await rejects(requester.refund(T6.id, 0), /never delivered/, "a disputed milestone cannot be refunded");
  await rejects(stranger.respond(T6.id, 0, { notes: "I am not the worker" }), /only the assigned worker/, "a stranger cannot respond");
  await rejects(stranger.expireDispute(T6.id, 0), /^409/, "expireDispute before the timeout is refused (409)");
  await rejects(stranger.claim(T6.id, 0), /not delivered/, "a disputed milestone cannot be claimed");
  const resp6 = await worker.respond(T6.id, 0, {
    notes: "Numbers reproduce on my box; see the log.",
    artifacts: [{ name: "run.log", mime: "text/plain", text: "p50 3.1ms\n" }],
  });
  eq(resp6.milestones[0]!.dispute!.evidence, 2, "two evidence boxes after the worker responds");
  await rejects(worker.respond(T6.id, 0, { notes: "twice" }), /^409/, "the worker can respond only once");

  const cases = await arbiter.arbiterCases();
  const case6 = cases.find((x) => x.task.id === T6.id)!;
  check(case6, "the arbiter sees T6 among its cases");
  eq(case6.evidence.length, 2, "the case carries both evidence boxes");
  check(case6.evidence.every((e) => e.problem === null && e.evidence), "every evidence box opens and passes the arbiter's checks");
  const reqEv = case6.evidence.find((e) => e.evidence!.role === "requester")!.evidence!;
  const wrkEv = case6.evidence.find((e) => e.evidence!.role === "worker")!.evidence!;
  eq(reqEv.role === "requester" ? reqEv.reason : "", reason6, "the arbiter reads the requester's reason");
  eq(reqEv.role === "requester" ? reqEv.delivery.notes : "", "delivery 6", "the arbiter reads the delivery as the requester saw it");
  eq(reqEv.brief.spec, "Private spec for: Dispute resolved by split", "the arbiter reads the opened brief");
  eq(wrkEv.role === "worker" ? wrkEv.notes : "", "Numbers reproduce on my box; see the log.", "the arbiter reads the worker's response");
  const evBoxes = (await raw("GET", "/api/arbiter/cases", { token: (await arbiter.signIn()).token })).data as { cases: { taskId: string; evidence: { box: string }[] }[] };
  check(evBoxes.cases.find((x) => x.taskId === T6.id)!.evidence.every((e) => e.box.startsWith(V2)), "evidence boxes are post-quantum (v2) boxes");
  await rejects(() => openBoxAny(evBoxes.cases.find((x) => x.taskId === T6.id)!.evidence[0]!.box, wKeys), /different key/, "the worker cannot open the arbiter's evidence boxes");
  const reqKeys6 = await requester.sealingKeys();
  await rejects(() => openBoxAny(evBoxes.cases.find((x) => x.taskId === T6.id)!.evidence[1]!.box, reqKeys6), /different key/, "the requester cannot open the worker's evidence either");

  await rejects(arbiter.resolve(T6.id, 0, "2.000001"), /exceeds/, "the arbiter cannot award more than the milestone");
  await rejects(requester.resolve(T6.id, 0, "1"), /not the pinned arbiter/, "a requester cannot resolve (SDK)");
  eq((await raw("POST", `/api/tasks/${T6.id}/milestones/0/resolve`, { token: rToken, body: { toPayeeAtomic: "1000000", signature: `0x${"00".repeat(65)}` } })).status, 403, "the API refuses resolve from a non-arbiter session (403)");
  const resolved6 = await arbiter.resolve(T6.id, 0, "0.75");
  const rm6 = resolved6.milestones[0]!;
  eq(rm6.status, "split", "T6 resolved as a split");
  eq(rm6.resolution?.toPayeeUsdg, "0.75", "resolution: 0.75 to the worker");
  eq(rm6.resolution?.toPayerUsdg, "1.25", "resolution: 1.25 back to the requester");
  eq(rm6.resolution?.how, "arbiter", "resolution decided by the arbiter");
  check(rm6.resolveTx, "resolution has a tx");
  eq(await chainStatus(rm6.agreementId!), Status.Split, "chain: T6 is Split");
  eq((await balance(W)) - pre6.w, parseUsdg("0.75"), "worker USDG +0.75");
  eq((await balance(R)) - pre6.r, parseUsdg("1.25"), "requester gets 1.25 of the 2 USDG back");
  eq(pre6.e - (await balance(c.escrow)), parseUsdg("2"), "escrow paid out exactly the 2 USDG of the split milestone");
  check(FINAL_TASK_STATES.includes(resolved6.state), "T6 task is in a final state after the split");
  eq((await arbiter.arbiterCases()).some((x) => x.task.id === T6.id), false, "the resolved case leaves the arbiter's list");
  await rejects(arbiter.resolve(T6.id, 0, "1"), /not in your disputed cases/, "a resolved case cannot be resolved again");

  // ---- release during dispute ----------------------------------------------------------------
  step("requester releases while disputed");
  const T7 = await lockedTask("Release during dispute", ["1"]);
  await worker.deliver(T7.id, 0, note(7));
  await requester.dispute(T7.id, 0, { reason: "Changed my mind after talking to the worker." });
  const w7 = await balance(W);
  const rel7 = await requester.release(T7.id, 0);
  eq(rel7.milestones[0]!.status, "released", "the requester can release a disputed milestone");
  eq(rel7.milestones[0]!.releaseHow, 1, "release during a dispute is how=1");
  eq((await balance(W)) - w7, parseUsdg("1"), "worker USDG +1 after release during dispute");
  eq(await chainStatus(rel7.milestones[0]!.agreementId!), Status.Released, "chain: T7 is Released");

  // ---- payee returns the money ---------------------------------------------------------------
  step("worker returns a delivered milestone to the payer");
  const T8 = await lockedTask("Worker gives the money back", ["1"]);
  const d8 = await worker.deliver(T8.id, 0, note(8));
  const r8 = await balance(R);
  const workerWallet = createWalletClient({ chain, transport: http(c.rpcUrl), account: privateKeyToAccount(c.keys[2]!) });
  await rejects(
    createWalletClient({ chain, transport: http(c.rpcUrl), account: privateKeyToAccount(c.keys[3]!) }).writeContract({
      address: c.escrow, abi: ESCROW_ABI, functionName: "returnToPayer", args: [d8.milestones[0]!.agreementId!],
    }),
    /NotPayee|revert/i,
    "only the payee can call returnToPayer",
  );
  const rtx = await workerWallet.writeContract({ address: c.escrow, abi: ESCROW_ABI, functionName: "returnToPayer", args: [d8.milestones[0]!.agreementId!] });
  eq((await pub.waitForTransactionReceipt({ hash: rtx })).status, "success", "payee's returnToPayer transaction succeeded");
  eq(await chainStatus(d8.milestones[0]!.agreementId!), Status.Refunded, "chain: T8 is Refunded");
  const synced8 = await requester.sync(T8.id);
  eq(synced8.milestones[0]!.status, "refunded", "sync records the returned milestone as refunded");
  eq((await balance(R)) - r8, parseUsdg("1"), "requester USDG +1 after the worker returned it");

  // ---- verifier auto-release + reputation ----------------------------------------------------
  step("autoRelease: attestation and ERC-8004 reputation");
  eq(c.workerAgentId, "1", "the dev chain registered agent id 1 for the demo worker");
  let probeId = "";
  await rejects(
    (async () => {
      const probe = await requester.postTask({ summary: "Probe task for the agent id check", category: "other", spec: "x", acceptance: "", milestones: [{ title: "a", amountUsdg: "1" }], deadlineHours: 24 });
      probeId = probe.task.id;
      await stranger.requestTask(probe.task.id, "stealing an identity", { agentId: c.workerAgentId });
    })(),
    /^422/,
    "a wallet that does not control the ERC-8004 agent id cannot claim it (422)",
  );
  eq((await requester.cancel(probeId)).state, "cancelled", "the probe task is cancelled");
  const T9 = await lockedTask("Auto-release with attestation", ["1"], { autoRelease: true, reviewWindowHours: 24, agentId: c.workerAgentId });
  check(T9.attestSecret && /^[0-9a-f]{64}$/.test(T9.attestSecret), "postTask returns the one-time attest secret for autoRelease");
  eq(T9.task.autoRelease, true, "T9 is an autoRelease task");
  eq(T9.task.workerAgentId, c.workerAgentId, "T9 records the worker's verified agent id");
  const ag9 = await pub.readContract({ address: c.escrow, abi: ESCROW_ABI, functionName: "agreements", args: [T9.task.milestones[0]!.agreementId!] });
  eq(getAddress(ag9[10]), c.verifier.address, "on-chain agreement carries the verifier");
  await rejects(requester.attest(T9.id, 0, T9.attestSecret!), /not delivered/, "attest before a delivery is refused");
  const d9 = await worker.deliver(T9.id, 0, note(9));
  const receipt9 = d9.milestones[0]!.receipt!;
  const hash9 = receiptHashOf(receipt9);
  const w9 = await balance(W);
  const attBase = `/api/tasks/${T9.id}/milestones/0/attest`;
  eq((await raw("POST", attBase, { headers: { authorization: "Bearer deadbeef" }, body: { receiptHash: hash9 } })).status >= 400, true, "attest with a wrong secret is refused");
  eq((await raw("POST", attBase, { token: rToken, body: { receiptHash: hash9 } })).status >= 400, true, "a session token is not an attest secret");
  const badHash = await raw("POST", attBase, { headers: { authorization: `Bearer ${T9.attestSecret}` }, body: { receiptHash: `0x${"ab".repeat(32)}` } });
  eq(badHash.status, 409, "attest with a hash that is not the on-chain receipt hash is refused (409)");
  await rejects(stranger.attest(T9.id, 0, "00".repeat(32)), /^40[13]/, "SDK attest with a wrong secret is refused");
  await rejects(stranger.attest(T9.id, 0, T9.attestSecret!, { artifactHash: `0x${"cd".repeat(32)}` }), /does not point/, "SDK attest pinned to a different delivery is refused");
  eq(await balance(W), w9, "no USDG moved by the rejected attestations");
  // A task without autoRelease cannot be attested at all.
  await rejects(stranger.attest(T4.id, 0, T9.attestSecret!), /autoRelease/, "attest on a task without autoRelease is refused");
  const att9 = await stranger.attest(T9.id, 0, T9.attestSecret!, { artifactHash: receipt9.artifactHash });
  eq(att9.milestones[0]!.status, "released", "attestation releases the milestone");
  eq(att9.milestones[0]!.releaseHow, 3, "release by verifier attestation is how=3");
  eq((await balance(W)) - w9, parseUsdg("1"), "worker USDG +1 via attestation");
  eq(await chainStatus(att9.milestones[0]!.agreementId!), Status.Released, "chain: T9 is Released");
  // Reputation is best effort and asynchronous: wait for the relayer's feedback transaction.
  let repTx: Hex | null = null;
  for (let i = 0; i < 40 && !repTx; i++) {
    repTx = (await worker.sync(T9.id)).milestones[0]!.reputationTx;
    if (!repTx) await Bun.sleep(500);
  }
  check(repTx, "the relayer wrote ERC-8004 feedback for the paid milestone (reputationTx)");
  eq((await pub.getTransactionReceipt({ hash: repTx! })).status, "success", "the reputation transaction succeeded on chain");
  const clients = await pub.readContract({ address: c.reputationRegistry, abi: REPUTATION_REGISTRY_ABI, functionName: "getClients", args: [BigInt(c.workerAgentId)] });
  check(clients.length >= 1, "the reputation registry lists a feedback client for the worker's agent id");
  const summaryRep = await pub.readContract({ address: c.reputationRegistry, abi: REPUTATION_REGISTRY_ABI, functionName: "getSummary", args: [BigInt(c.workerAgentId), clients as readonly Address[], "sealcove", "milestone-paid"] });
  eq(Number(summaryRep[0]), 1, "exactly one feedback entry tagged sealcove/milestone-paid");
  eq(summaryRep[1], parseUsdg("1"), "the feedback value is the paid amount in USDG atomic units");
  eq(summaryRep[2], 6, "the feedback value has 6 decimals");
  // Money paid without a verified agent id writes no feedback (T7 was released without one).
  eq((await requester.getTask(T7.id)).task.milestones[0]!.reputationTx, null, "a worker without an agent id gets no reputation write");

  // ---- v1 fallback ---------------------------------------------------------------------------
  step("v1 recipients: boxes without PQ keys still work");
  const legacyBrief: Brief = {
    v: 1, summary: "Legacy v1 requester and worker", spec: "legacy private spec", acceptance: "ok", verifier: null,
    milestones: [{ title: "only", amountUsdg: "1" }], deadlineHours: 720, reviewWindowHours: 72, autoRelease: false, attachments: [], salt: newSalt(),
  };
  const lrKeys = await legacyRequester.sealingKeys();
  const lrToken = (await legacyRequester.signIn()).token;
  const posted = await raw("POST", "/api/tasks", {
    token: lrToken,
    body: {
      summary: legacyBrief.summary, category: "other", milestones: [{ amountUsdg: "1" }], deadlineHours: 720, reviewWindowHours: 72, autoRelease: false,
      commitment: commitmentOf(legacyBrief), requesterKey: lrKeys.x25519.pub, box: seal(JSON.stringify(legacyBrief), lrKeys.x25519.pub),
      // A wallet without a PQ key signs `0x` in the post-quantum slot.
      requesterKeySig: await legacyRequester.account.signTypedData(keyBindingTypedData(legacyRequester.address, lrKeys.x25519.pub, null)),
    },
  });
  eq(posted.status, 200, "a v1-only requester (no PQ key) can still post a task");
  const legacyId = (posted.data as { task: PublicTask }).task.id;
  eq((posted.data as { task: PublicTask }).task.requesterKeyPq, null, "the task records no PQ key for the v1 requester");
  const lwKeys = await legacyWorker.sealingKeys();
  const lwReq = await raw("POST", `/api/tasks/${legacyId}/request`, { token: (await legacyWorker.signIn()).token, body: { workerKey: lwKeys.x25519.pub, workerKeySig: await legacyWorker.account.signTypedData(keyBindingTypedData(legacyWorker.address, lwKeys.x25519.pub, null)), pitch: "v1 worker" } });
  eq(lwReq.status, 200, "a v1-only worker (no PQ key) can still request");
  await legacyRequester.approve(legacyId, legacyWorker.address);
  const lw = await legacyWorker.getTask(legacyId);
  check(lw.boxes.find((b) => b.kind === "brief-worker")!.box.startsWith(V1), "the brief for a v1-only worker is a v1 box");
  eq((await legacyWorker.openBrief(legacyId)).spec, "legacy private spec", "the v1 worker opens its brief");
  await legacyRequester.lockAll(legacyId);
  await legacyWorker.deliver(legacyId, 0, note(10));
  const legacyOpened = await legacyRequester.openDeliveries(legacyId);
  eq(legacyOpened[0]!.boxVersion, 1, "the delivery to a v1-only requester is a v1 box");
  eq(legacyOpened[0]!.delivery.notes, "delivery 10", "the v1 requester opens the delivery");
  const lrel = await legacyRequester.release(legacyId, 0);
  eq(lrel.milestones[0]!.status, "released", "the v1 pair completes: released");
  const legacyBadBox = await raw("POST", "/api/tasks", {
    token: rToken,
    body: { summary: "x", category: "other", milestones: [{ amountUsdg: "1" }], deadlineHours: 24, commitment: `0x${"11".repeat(32)}`, requesterKey: (await requester.sealingKeys()).x25519.pub, requesterKeyPq: (await requester.sealingKeys()).pq.publicKey, box: seal("x", (await requester.sealingKeys()).x25519.pub) },
  });
  eq(legacyBadBox.status, 400, "a v1 box to a recipient with a PQ key is refused (400)");

  // ---- MCP: dispute with a full refund -------------------------------------------------------
  step("MCP: dispute (two-step) → respond → arbiter resolves");
  const T11 = await lockedTask("MCP dispute", ["1"]);
  await worker.deliver(T11.id, 0, note(11));
  await rejects(callTool(rm, rKeyHex, "sealcove_dispute", { id: T11.id, milestone: 0 }), /reason/, "MCP dispute needs a reason on the first call");
  const dsum = await callTool<{ confirmId: string; arbiter: string; amountUsdg: string; reviewEndsIso: string; sealedToArbiter: string }>(rm, rKeyHex, "sealcove_dispute", { id: T11.id, milestone: 0, reason: "Output is empty." });
  check(typeof dsum.confirmId === "string", "MCP dispute first call returns a confirmId");
  eq(getAddress(dsum.arbiter), c.arbiter.address, "MCP dispute summary names the arbiter");
  eq(dsum.amountUsdg, "1", "MCP dispute summary shows the amount");
  eq((await requester.getTask(T11.id)).task.milestones[0]!.status, "delivered", "nothing is disputed before the confirmation");
  await rejects(callTool(wm, wKeyHex, "sealcove_dispute", { id: T11.id, milestone: 0, confirmId: dsum.confirmId }), /unknown confirmId|only the requester/, "another wallet's MCP cannot use the confirmId");
  const ddone = await callTool<{ disputed: boolean; dispute: { evidence: number } }>(rm, rKeyHex, "sealcove_dispute", { id: T11.id, milestone: 0, confirmId: dsum.confirmId });
  eq(ddone.disputed, true, "MCP dispute confirmed");
  await rejects(callTool(rm, rKeyHex, "sealcove_dispute", { id: T11.id, milestone: 0, confirmId: dsum.confirmId }), /unknown confirmId/, "dispute confirmId is single use");
  const wresp = await callTool<{ responded: boolean }>(wm, wKeyHex, "sealcove_respond", { id: T11.id, milestone: 0, notes: "It is in the attached file.", artifacts: [{ name: "a.txt", mime: "text/plain", text: "content" }] });
  eq(wresp.responded, true, "MCP respond records the worker's answer");
  const acases = await callTool<{ cases: { task: string; evidence: { role?: string; reason?: string; notes?: string; problem?: string }[] }[] }>(am, c.arbiter.key, "sealcove_arbiter_cases");
  const mcase = acases.cases.find((x) => x.task === T11.id)!;
  check(mcase, "MCP arbiter_cases lists the disputed milestone");
  check(mcase.evidence.some((e) => unwrap(e.reason) === "Output is empty.") && mcase.evidence.some((e) => unwrap(e.notes) === "It is in the attached file."), "MCP arbiter_cases shows both parties' sealed evidence (wrapped as untrusted data)");
  const r11 = await balance(R);
  const rsum = await callTool<{ confirmId: string; toWorkerUsdg: string; toRequesterUsdg: string }>(am, c.arbiter.key, "sealcove_arbiter_resolve", { id: T11.id, milestone: 0, toPayeeUsdg: "0" });
  eq(rsum.toRequesterUsdg, "1", "MCP resolve summary: 1 USDG back to the requester");
  eq((await requester.getTask(T11.id)).task.milestones[0]!.status, "disputed", "nothing is resolved before the confirmation");
  await rejects(callTool(wm, wKeyHex, "sealcove_arbiter_resolve", { id: T11.id, milestone: 0, confirmId: rsum.confirmId }), /unknown confirmId/, "the worker's MCP cannot use the arbiter's confirmId");
  const rdone = await callTool<{ resolved: boolean; status: string }>(am, c.arbiter.key, "sealcove_arbiter_resolve", { id: T11.id, milestone: 0, confirmId: rsum.confirmId });
  eq(rdone.status, "refunded", "a zero award refunds the milestone");
  eq((await balance(R)) - r11, parseUsdg("1"), "requester USDG +1 after a zero award");
  eq(await chainStatus(T11.task.milestones[0]!.agreementId!), Status.Refunded, "chain: T11 is Refunded");

  // ---- time-based settlements ---------------------------------------------------------------
  step("review window over: claim (SDK and MCP); a late dispute is refused");
  await rejects(stranger.refund(t2.id, 0), /^409/, "refund before the deadline is refused (409)");
  await advance(3700);
  await rejects(requester2.dispute(T4.id, 0, { reason: "too late" }), /^409/, "a dispute after the review window is refused (409)");
  const w4 = await balance(W);
  const claimed4 = await stranger.claim(T4.id, 0);
  eq(claimed4.milestones[0]!.status, "released", "anyone can claim after the review window");
  eq(claimed4.milestones[0]!.releaseHow, 2, "claim is how=2");
  check(claimed4.milestones[0]!.claimTx, "claim has a tx");
  eq((await balance(W)) - w4, parseUsdg("1"), "worker USDG +1 via claim");
  eq(await chainStatus(claimed4.milestones[0]!.agreementId!), Status.Released, "chain: T4 is Released");
  await rejects(stranger.claim(T4.id, 0), /not delivered/, "a claimed milestone cannot be claimed again");

  step("task 2: refund after the deadline (never delivered)");
  const rPreRefund = await balance(R);
  const refunded = await stranger.refund(t2.id, 0);
  eq(refunded.milestones[0]!.status, "refunded", "task 2 milestone refunded");
  eq(refunded.state, "refunded", "task 2 state refunded");
  eq((await balance(R)) - rPreRefund, parseUsdg("1"), "requester USDG +1: task 2's lock restored by the refund");
  eq(await chainStatus(refunded.milestones[0]!.agreementId!), Status.Refunded, "chain: task 2 is Refunded");
  await rejects(stranger.refund(t1.id, 1), /never delivered/, "refund of delivered work is refused (SDK)");
  const refundRaw = await raw("POST", `/api/tasks/${t1.id}/milestones/1/refund`, { token: (await stranger.signIn()).token, body: {} });
  eq(refundRaw.status, 409, "the API refuses a refund of a delivered milestone (409)");

  step("task 1: release milestone 1");
  const w1 = await balance(W);
  const rel1 = await requester.release(t1.id, 1);
  eq(rel1.milestones[1]!.status, "released", "milestone 1 released");
  eq(rel1.state, "paid", "task 1 state paid");
  eq((await balance(W)) - w1, parseUsdg("2"), "worker USDG +2");
  eq((await worker.sync(t1.id)).state, "paid", "sync keeps task 1 paid");

  const sm = await startMcp(c.keys[3]!, c);
  const csum = await callTool<{ confirmId: string; amountUsdg: string; payee: string }>(sm, c.keys[3]!, "sealcove_claim", { id: T5.id, milestone: 0 });
  eq(csum.amountUsdg, "1", "MCP claim summary shows the amount");
  eq(getAddress(csum.payee), W, "MCP claim summary shows the payee");
  eq((await requester.getTask(T5.id)).task.milestones[0]!.status, "delivered", "nothing is claimed before the confirmation");
  const w5 = await balance(W);
  const cdone = await callTool<{ claimed: boolean; releaseHow: number }>(sm, c.keys[3]!, "sealcove_claim", { id: T5.id, milestone: 0, confirmId: csum.confirmId });
  eq(cdone.claimed, true, "MCP claim confirmed");
  eq(cdone.releaseHow, 2, "MCP claim is how=2");
  eq((await balance(W)) - w5, parseUsdg("1"), "worker USDG +1 via MCP claim");

  step("dispute timeout: expireDispute after 14 days");
  const pre12b = await balance(requester2.address);
  await rejects(stranger.expireDispute(T12.id, 0), /^409/, "expireDispute is refused before 14 days");
  await advance(14 * 86400);
  const expired = await stranger.expireDispute(T12.id, 0);
  eq(expired.milestones[0]!.status, "split", "expireDispute splits the amount (no ruling in time)");
  eq(expired.milestones[0]!.resolution?.how, "timeout", "the resolution is recorded as a timeout");
  eq((await balance(requester2.address)) - pre12b, parseUsdg("0.5"), "requester USDG +0.5 after the dispute expired");
  eq(await chainStatus(expired.milestones[0]!.agreementId!), Status.Split, "chain: T12 is Split");
  await rejects(arbiter.resolve(T12.id, 0, "1"), /not in your disputed cases/, "the arbiter cannot rule on an expired dispute");

  step("everything settled: stats, agent record, conservation");
  const stats = await stranger.stats();
  eq(stats.tasks.posted, 13, "stats: 13 tasks posted");
  eq(stats.tasks.cancelled, 1, "stats: 1 cancelled (the probe)");
  eq(stats.money.paidUsdg, "12.25", "stats: 12.25 USDG paid to workers (the splits count the worker's 0.75 and the timeout's 0.5)");
  eq(stats.money.refundedUsdg, "4.75", "stats: 4.75 USDG refunded to requesters (the splits count the requester's 1.25 and the timeout's 0.5)");
  eq(stats.money.lockedUsdg, "0", "stats: no USDG left locked");
  eq(stats.people.requesters, 3, "stats: 3 requesters");
  eq(stats.people.agents, 2, "stats: 2 agents");
  const rec = await stranger.agent(W);
  eq(getAddress(rec.address), W, "agent record address");
  eq(rec.usdgEarned, "11.25", "agent earned 11.25 USDG");
  eq(rec.milestonesReleased, 7, "agent: 7 milestones released");
  eq(rec.milestonesRefunded, 3, "agent: 3 milestones refunded (task 2, T8, T11)");
  eq((rec as { milestonesSplit?: number }).milestonesSplit, 2, "agent: 2 milestones split (T6 by the arbiter, T12 by timeout)");
  eq((rec as { agentId?: string | null }).agentId, c.workerAgentId, "agent record shows the verified ERC-8004 id");
  eq(await balance(c.escrow), e0, "escrow holds nothing once every agreement is final");

  // ---- PQ everywhere --------------------------------------------------------------------------
  step("post-quantum sealing is in use on every v2 task");
  for (const [id, by] of [[T4.id, requester2], [T5.id, requester2], [T12.id, requester2], [T6.id, requester], [T7.id, requester], [T8.id, requester], [T9.id, requester], [T11.id, requester]] as const) {
    const r = await by.getTask(id);
    const bs = r.boxes.filter((b) => b.kind === "brief-requester" || b.kind === "delivery");
    check(bs.length >= 1 && bs.every((b) => b.box.startsWith(V2)), `task ${id}: requester-side boxes are v2`);
  }

  // ---- public proof + metrics ------------------------------------------------------------------
  step("public proof and metrics contain nothing sealed");
  const needles = [
    SPEC.slice(0, 30), "secret-reason-6", "Private spec for", "legacy private spec", "Numbers reproduce", "delivery 6", T9.attestSecret!,
    "sealcove-seal:", ...c.keys.map((k) => k.slice(2).toLowerCase()), "attestSecret",
  ];
  const clean = (what: string, text: string) => {
    const hit = needles.find((n) => text.toLowerCase().includes(n.toLowerCase())) ?? text.match(/"box"|"boxes"|"evidence":\s*\[/)?.[0];
    check(!hit, `${what} contains nothing sealed${hit ? ` (found ${hit})` : ""}`);
  };
  const proof6 = await raw("GET", `/api/proof/${T6.id}`);
  eq(proof6.status, 200, "GET /api/proof/:id is public (no session)");
  clean("proof of T6", proof6.text);
  const p6 = proof6.data as { version: number; live: boolean; milestones: { status: string; resolution: { toPayeeUsdg: string } | null; txs: Record<string, { hash: string } | null>; onChain: { status: string; consistent: boolean; arbiter: string } | null }[]; chain: { arbiter: string } };
  eq(p6.live, true, "proof reads the escrow live");
  eq(p6.milestones[0]!.onChain?.status, "Split", "proof: on-chain agreement is Split");
  eq(p6.milestones[0]!.onChain?.consistent, true, "proof: database and chain agree");
  eq(p6.milestones[0]!.resolution?.toPayeeUsdg, "0.75", "proof shows the resolution");
  check(p6.milestones[0]!.txs.lock && p6.milestones[0]!.txs.dispute && p6.milestones[0]!.txs.resolve, "proof links the lock, dispute and resolve transactions");
  eq(getAddress(p6.chain.arbiter), c.arbiter.address, "proof names the arbiter");
  const proof9 = await raw("GET", `/api/proof/${T9.id}`);
  clean("proof of T9", proof9.text);
  const p9 = proof9.data as { reputation: { agentId: string; feedbacks: { tx: { hash: string } }[] } | null; milestones: { releaseHow: number }[] };
  eq(p9.milestones[0]!.releaseHow, 3, "proof of T9 shows release by attestation");
  eq(p9.reputation?.agentId, c.workerAgentId, "proof of T9 shows the reputation agent id");
  eq(p9.reputation?.feedbacks[0]?.tx.hash.toLowerCase(), repTx!.toLowerCase(), "proof of T9 links the reputation transaction");
  eq((await raw("GET", "/api/proof/0000000000000000")).status, 404, "proof of an unknown task is 404");
  const metrics = await raw("GET", "/api/metrics");
  eq(metrics.status, 200, "GET /api/metrics is public");
  clean("metrics JSON", metrics.text);
  const mj = metrics.data as { disputes: { opened: number; byArbiter: number; expired: number; splits: number }; releases: { byPayer: number; byClaim: number; byAttestation: number; byArbiter: number }; milestones: { split: number }; reputation: { written: number } };
  eq(mj.disputes.opened, 4, "metrics: 4 disputes opened (T6, T7, T11, T12)");
  eq(mj.disputes.byArbiter, 2, "metrics: 2 resolved by the arbiter (T6 split, T11 refund)");
  eq(mj.disputes.expired, 1, "metrics: 1 expired (T12)");
  eq(mj.disputes.splits, 2, "metrics: 2 splits (T6 by the arbiter, T12 by timeout)");
  eq(mj.releases.byClaim, 2, "metrics: 2 releases by claim");
  eq(mj.releases.byAttestation, 1, "metrics: 1 release by attestation");
  eq(mj.reputation.written, 1, "metrics: 1 reputation write");
  const prom = await raw("GET", "/metrics");
  eq(prom.status, 200, "GET /metrics (Prometheus) is public");
  check(prom.text.includes("sealcove_disputes") && prom.text.includes("sealcove_releases"), "Prometheus text exposes the dispute and release aggregates");
  check(![R, W, T6.id, T9.id, c.arbiter.address].some((x) => prom.text.toLowerCase().includes(x.toLowerCase())), "Prometheus text carries no task id and no address");
  clean("Prometheus text", prom.text);

  // ---- money conservation ----------------------------------------------------------------------
  step("everything settled");
  eq(await balance(c.escrow), e0, "escrow holds nothing once every agreement is final");
  const finalStats = await stranger.stats();
  check(parseUsdg(finalStats.money.lockedUsdg) === 0n, "stats: no USDG left locked");

  // ---- escrow v2.1 contract rules, straight on chain -----------------------------------------------
  await escrowChecks({ c, check, eq, rejects, step, advance });

  console.log(`\nPASS  ${passed.length} checks — v1 flow (post → request → approve → x402 lock → sealed brief → deliver → release / refund, stats, MCP) and v2 (review window + claim, dispute + respond + arbiter split / refund / timeout, release during dispute, returnToPayer, auto-release attestation, ERC-8004 reputation, post-quantum boxes + v1 fallback, arbiter-only endpoints, proof + metrics, MCP dispute + claim)`);
  console.log(`      worker earned ${formatUsdg((await balance(W)) - parseUsdg("1000"))} USDG on chain`);
}

let code = 0;
try {
  await main();
} catch (e) {
  code = 1;
  console.error(`\n${e instanceof SealCoveError ? `SealCoveError ${e.message}` : e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  if (apiLog.length) console.error(`\n--- API output (last 4000 chars) ---\n${apiLog.join("").slice(-4000)}`);
  console.error(`\nFAILED after ${passed.length} passing checks`);
} finally {
  for (const m of live.mcp) await m.close().catch(() => {});
  if (live.api && live.api.exitCode === null) {
    live.api.kill("SIGTERM");
    await live.api.exited;
  }
  if (live.chain) await live.chain.stop();
  rmSync(dbDir, { recursive: true, force: true });
}
process.exit(code);
