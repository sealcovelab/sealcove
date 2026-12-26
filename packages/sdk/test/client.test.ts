import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { getAddress, verifyTypedData, zeroHash, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { parseSiweMessage } from "viem/siwe";
import {
  CHAIN_ID,
  NETWORK,
  LOCK_SCHEME,
  PAYMENT_HEADER,
  USDG,
  X402_VERSION,
  ZERO_ADDRESS,
  agreementIdOf,
  boxHash,
  boxTo,
  decodePaymentHeader,
  deliverTypedData,
  deriveSealingKeys,
  keyBindingTypedData,
  disputeTypedData,
  encodePaymentRequired,
  keyId,
  normUsdg,
  openBoxAny,
  parseUsdg,
  randomHex,
  receiptHashOf,
  receiveAuthorizationTypedData,
  releaseTypedData,
  resolveTypedData,
  sealTo,
  sealingMessage,
  termsHashOf,
  type AppConfig,
  type Hex,
  type PaymentRequired,
  type PublicTask,
  type TaskBox,
  type TaskRequest,
} from "@sealcove/core";
import { SealCoveClient, SealCoveError, type DisputeEvidence, type WebhookInfo } from "../src/index.ts";

// X-Wing key derivation and decapsulation are pure JS and take seconds on a loaded machine.
setDefaultTimeout(120_000);

const ESCROW = getAddress("0x00000000000000000000000000000000000e5c20");
const REQUESTER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
const WORKER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as const;
const ARBITER_KEY = "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" as const;
const VERIFIER = getAddress("0x0000000000000000000000000000000000000ee1");
const OTHER = getAddress("0x0000000000000000000000000000000000000bad");
const ARBITER = privateKeyToAccount(ARBITER_KEY).address;
const SECRET = "attest-secret-for-tests";

interface Tamper {
  /** `/approve` records this wallet as the worker instead of the one the requester chose. */
  approvedWorker?: Address;
  payee?: Address;
  arbiter?: Address;
  reviewWindow?: number;
  /** Requests are served to the requester with these keys: under the worker's original signature, or under `sig` when given. */
  workerKey?: { key: Hex; keyPq: Hex | null; sig?: Hex };
  /** The task is served to the worker with another requester key under the requester's original signature. */
  requesterKey?: { key: Hex; keyPq: Hex | null };
  /** `/api/config` serves another arbiter key under the arbiter's original signature. */
  arbiterKey?: { key: Hex; keyPq: Hex | null };
  /** The server forgets every key signature (an older server, or one hiding them). */
  dropKeySigs?: boolean;
}

interface FakeOptions {
  tamper?: Tamper;
  /** Server config advertises this arbiter address (default: the real one). */
  configArbiter?: Address;
}

interface Rec {
  task: PublicTask;
  boxes: TaskBox[];
  requests: TaskRequest[];
  evidence: { side: "requester" | "worker"; hash: Hex; box: string; milestone: number }[];
}

/** In-process stand-in for the HTTP API: just enough routes to drive the v2 flows. */
function fakeServer(o: FakeOptions = {}) {
  const sessions = new Map<string, Address>();
  const tasks = new Map<string, Rec>();
  const paymentHeaders: string[] = [];
  const calls: { path: string; body: Record<string, unknown>; auth: string | null }[] = [];
  let arbiterKeys: { key: Hex; keyPq: Hex; keySig: Hex | null } | null = null;
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  const config = (): AppConfig =>
    ({
      chainId: CHAIN_ID,
      rpcUrl: "",
      explorerUrl: "",
      usdg: { ...USDG },
      escrow: ESCROW,
      arbiter: o.configArbiter ?? ARBITER,
      verifier: VERIFIER,
      arbiterKey: o.tamper?.arbiterKey?.key ?? arbiterKeys?.key ?? null,
      arbiterKeyPq: o.tamper?.arbiterKey ? o.tamper.arbiterKey.keyPq : (arbiterKeys?.keyPq ?? null),
      arbiterKeySig: o.tamper?.dropKeySigs ? null : (arbiterKeys?.keySig ?? null),
    }) as unknown as AppConfig;

  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const me = sessions.get(headers.get("authorization")?.slice(7) ?? "") ?? null;
    const p = url.pathname;
    if (method === "POST") calls.push({ path: p, body, auth: headers.get("authorization") });
    if (p === "/api/config") return json(200, config());
    if (p === "/api/auth/nonce") return json(200, { nonce: "a1b2c3d4e5f6g7h8" });
    if (p === "/api/auth/verify") {
      const m = parseSiweMessage(body.message);
      expect(m.domain).toBe(url.host);
      expect(m.chainId).toBe(CHAIN_ID);
      const token = randomHex(16);
      sessions.set(token, getAddress(m.address!));
      // Like the real server: the token is in the body only for clients that ask for it.
      return json(200, url.searchParams.get("token") === "1" ? { address: m.address, token } : { address: m.address });
    }
    const m0 = p.match(/^\/api\/tasks\/([0-9a-f]{16})\/milestones\/(\d)\/attest$/);
    if (m0) {
      const t = tasks.get(m0[1]!)!.task;
      const ms = t.milestones[Number(m0[2])]!;
      if (headers.get("authorization") !== `Bearer ${SECRET}`) return json(401, { error: "bad attest secret" });
      if (body.receiptHash !== receiptHashOf(ms.receipt!)) return json(409, { error: "receipt hash mismatch" });
      ms.status = "released";
      ms.releaseHow = 3;
      t.state = "paid";
      return json(200, { task: t });
    }
    if (!me) return json(401, { error: "not signed in" });
    if (p === "/api/arbiter/key") {
      if (me !== ARBITER) return json(403, { error: "not the arbiter" });
      arbiterKeys = { key: body.key, keyPq: body.keyPq, keySig: body.keySig ?? null };
      return json(200, { ok: true });
    }
    if (p === "/api/arbiter/cases") {
      if (me !== ARBITER) return json(403, { error: "not the arbiter" });
      const cases = [...tasks.values()].flatMap((r) =>
        r.task.milestones.filter((ms) => ms.status === "disputed").map((ms) => ({
          taskId: r.task.id, milestone: ms.index, openedAt: ms.dispute!.openedAt, expiresAt: ms.dispute!.expiresAt,
          evidence: r.evidence.filter((b) => b.milestone === ms.index),
        })),
      );
      return json(200, { cases });
    }
    if (p === "/api/tasks" && method === "POST") {
      const id = randomHex(8).slice(2);
      const milestones = body.milestones.map((m: { amountUsdg: string }, index: number) => ({
        index, amountUsdg: normUsdg(m.amountUsdg), status: "pending", agreementId: null, salt: null,
        lockTx: null, releaseTx: null, refundTx: null, deliveredTx: null, disputeTx: null, claimTx: null, resolveTx: null,
        receipt: null, deliveries: 0, reviewEndsAt: null, dispute: null, resolution: null, releaseHow: null, reputationTx: null,
      }));
      const task: PublicTask = {
        id, state: "open", category: body.category, summary: body.summary, requester: me, requesterKey: body.requesterKey,
        requesterKeyPq: body.requesterKeyPq ?? null, requesterKeySig: body.requesterKeySig ?? null, worker: null, workerKey: null,
        workerKeyPq: null, workerKeySig: null, workerAgentId: null,
        bountyUsdg: "5", deadlineHours: body.deadlineHours, reviewWindowHours: body.reviewWindowHours, autoRelease: body.autoRelease,
        deadlineAt: null, commitment: body.commitment, termsHash: termsHashOf(body.commitment), milestones, requests: 0, teamTest: false, createdAt: 0, updatedAt: 0,
      };
      tasks.set(id, { task, boxes: [{ kind: "brief-requester", hash: boxHash(body.box), to: boxTo(body.box), box: body.box, milestone: null }], requests: [], evidence: [] });
      return json(200, { task, ...(body.autoRelease ? { attestSecret: SECRET } : {}) });
    }
    const m = p.match(/^\/api\/tasks\/([0-9a-f]{16})(\/.*)?$/);
    const rec = m && tasks.get(m[1]!);
    if (!rec) return json(404, { error: "no task" });
    const t = rec.task;
    const rest = m![2] ?? "";
    const role = me === t.requester ? "requester" : me === t.worker ? "worker" : "viewer";
    if (rest === "" && method === "GET") {
      const boxes = rec.boxes.filter((b) =>
        role === "requester" ? b.kind === "brief-requester" || b.kind === "delivery" : role === "worker" && b.kind === "brief-worker",
      );
      const wk = o.tamper?.workerKey;
      const rk = o.tamper?.requesterKey;
      const requests = rec.requests.map((r) => ({
        ...r,
        ...(wk ? { workerKey: wk.key, workerKeyPq: wk.keyPq, ...(wk.sig ? { workerKeySig: wk.sig } : {}) } : {}),
        ...(o.tamper?.dropKeySigs ? { workerKeySig: null } : {}),
      }));
      const served: PublicTask = {
        ...t,
        ...(rk && role === "worker" ? { requesterKey: rk.key, requesterKeyPq: rk.keyPq } : {}),
        ...(o.tamper?.dropKeySigs ? { requesterKeySig: null, workerKeySig: null } : {}),
      };
      return json(200, { task: served, role, boxes, requests: role === "requester" ? requests : [] });
    }
    if (rest === "/request") {
      rec.requests.push({
        worker: me, workerKey: body.workerKey, workerKeyPq: body.workerKeyPq ?? null, workerKeySig: body.workerKeySig ?? null,
        agentId: body.agentId ?? null, pitch: body.pitch, createdAt: 0,
      });
      return json(200, { task: t });
    }
    const verifierOf = () => (t.autoRelease ? VERIFIER : ZERO_ADDRESS);
    const idOf = (ms: PublicTask["milestones"][number], payee: Address, arbiter: Address = ARBITER, reviewWindow = t.reviewWindowHours * 3600) =>
      agreementIdOf(ESCROW, CHAIN_ID, {
        payer: t.requester, payee, amount: parseUsdg(ms.amountUsdg), deadline: t.deadlineAt!, termsHash: t.termsHash, salt: ms.salt!,
        reviewWindow, arbiter, verifier: verifierOf(),
      });
    if (rest === "/approve") {
      const req = rec.requests.find((r) => r.worker === getAddress(body.worker))!;
      expect(boxTo(body.box)).not.toBe(rec.boxes[0]!.to);
      t.state = "locking";
      t.worker = o.tamper?.approvedWorker ?? req.worker;
      t.workerKey = req.workerKey;
      t.workerKeyPq = req.workerKeyPq;
      t.workerKeySig = req.workerKeySig;
      t.deadlineAt = Math.floor(Date.now() / 1000) + t.deadlineHours * 3600;
      for (const ms of t.milestones) {
        ms.salt = randomHex(32);
        ms.agreementId = idOf(ms, t.worker);
      }
      rec.boxes.push({ kind: "brief-worker", hash: boxHash(body.box), to: boxTo(body.box), box: body.box, milestone: null });
      return json(200, { task: t });
    }
    const act = rest.match(/^\/milestones\/(\d)\/([a-z-]+)$/);
    if (!act) return json(404, { error: `no route ${method} ${p}` });
    const ms = t.milestones[Number(act[1])]!;
    const verbs = act[2]!;
    if (verbs === "lock") {
      const header = headers.get(PAYMENT_HEADER);
      if (!header) {
        const payee = o.tamper?.payee ?? t.worker!;
        const arbiter = o.tamper?.arbiter ?? ARBITER;
        const reviewWindow = o.tamper?.reviewWindow ?? t.reviewWindowHours * 3600;
        const pr: PaymentRequired = {
          x402Version: X402_VERSION, error: "payment required",
          resource: { url: p, description: "lock", mimeType: "application/json" },
          accepts: [{
            scheme: LOCK_SCHEME, network: NETWORK, amount: parseUsdg(ms.amountUsdg).toString(), asset: USDG.address, payTo: ESCROW,
            maxTimeoutSeconds: 600,
            extra: { name: USDG.name, version: USDG.version, primaryType: "ReceiveWithAuthorization",
              agreement: {
                id: idOf(ms, payee, arbiter, reviewWindow), payer: t.requester, payee, amount: parseUsdg(ms.amountUsdg).toString(),
                deadline: t.deadlineAt!, termsHash: t.termsHash, salt: ms.salt!, reviewWindow, arbiter, verifier: verifierOf(),
              } },
          }],
        };
        return json(402, pr, { "PAYMENT-REQUIRED": encodePaymentRequired(pr) });
      }
      paymentHeaders.push(header);
      ms.status = "locked";
      if (t.milestones.every((x) => x.status === "locked")) t.state = "working";
      return json(200, { task: t });
    }
    if (verbs === "deliver") {
      const receiptHash = receiptHashOf(body.receipt);
      const sig = { address: me, signature: body.signature };
      if (!(await verifyTypedData({ ...deliverTypedData(CHAIN_ID, ESCROW, ms.agreementId!, receiptHash, BigInt(body.validBefore)), ...sig }))) return json(400, { error: "bad Deliver signature" });
      ms.status = "delivered";
      ms.receipt = { ...body.receipt, deliveredAt: 1 };
      ms.deliveries += 1;
      ms.reviewEndsAt = 1_000_000;
      rec.boxes.push({ kind: "delivery", hash: boxHash(body.box), to: boxTo(body.box), box: body.box, milestone: ms.index });
      return json(200, { task: t });
    }
    if (verbs === "dispute") {
      const typed = disputeTypedData(CHAIN_ID, ESCROW, ms.agreementId!, receiptHashOf(ms.receipt!), BigInt(body.validBefore));
      if (!(await verifyTypedData({ ...typed, address: me, signature: body.signature }))) return json(400, { error: "bad Dispute signature" });
      ms.status = "disputed";
      ms.dispute = { openedAt: 2, expiresAt: 3, evidence: 1 };
      rec.evidence.push({ side: "requester", hash: boxHash(body.box), box: body.box, milestone: ms.index });
      return json(200, { task: t });
    }
    if (verbs === "release") {
      const typed = releaseTypedData(CHAIN_ID, ESCROW, ms.agreementId!, t.worker!, ms.receipt ? receiptHashOf(ms.receipt) : zeroHash, BigInt(body.validBefore));
      if (!(await verifyTypedData({ ...typed, address: me, signature: body.signature }))) return json(400, { error: "bad Release signature" });
      ms.status = "released";
      return json(200, { task: t });
    }
    if (verbs === "respond") {
      if (ms.status !== "disputed") return json(409, { error: "not disputed" });
      rec.evidence.push({ side: "worker", hash: boxHash(body.box), box: body.box, milestone: ms.index });
      return json(200, { task: t });
    }
    if (verbs === "resolve") {
      if (me !== ARBITER) return json(403, { error: "not the arbiter" });
      const atomic = BigInt(body.toPayeeAtomic);
      if (!(await verifyTypedData({ ...resolveTypedData(CHAIN_ID, ESCROW, ms.agreementId!, atomic, BigInt(body.validBefore)), address: me, signature: body.signature }))) return json(400, { error: "bad Resolve signature" });
      ms.status = atomic === parseUsdg(ms.amountUsdg) ? "released" : atomic === 0n ? "refunded" : "split";
      return json(200, { task: t });
    }
    if (verbs === "claim") {
      ms.status = "released";
      return json(200, { task: t });
    }
    if (verbs === "expire-dispute") {
      ms.status = "refunded";
      return json(200, { task: t });
    }
    if (verbs === "refund") {
      ms.status = "refunded";
      return json(200, { task: t });
    }
    return json(404, { error: `no route ${method} ${p}` });
  };
  return { fetch: handler as typeof fetch, paymentHeaders, calls };
}

const BASE = "http://sealcove.test:8787";
const pins = { escrow: ESCROW, usdg: USDG.address, chainId: CHAIN_ID, arbiter: ARBITER, verifier: VERIFIER } as const;

function clients(server: { fetch: typeof fetch }, expectOverride: Partial<typeof pins> = {}) {
  const opts = { baseUrl: BASE, fetch: server.fetch, expect: { ...pins, ...expectOverride } };
  return {
    requester: new SealCoveClient({ ...opts, account: privateKeyToAccount(REQUESTER_KEY) }),
    worker: new SealCoveClient({ ...opts, account: privateKeyToAccount(WORKER_KEY) }),
    arbiter: new SealCoveClient({ ...opts, account: privateKeyToAccount(ARBITER_KEY) }),
  };
}

async function setup(o: FakeOptions = {}, post: { autoRelease?: boolean; reviewWindowHours?: number } = {}) {
  const server = fakeServer(o);
  const { requester, worker, arbiter } = clients(server);
  const { task, attestSecret } = await requester.postTask({
    summary: "Fake task", category: "code", spec: "secret spec", acceptance: "tests pass", verifier: null,
    milestones: [{ title: "a", amountUsdg: "3" }, { title: "b", amountUsdg: "2.0" }], deadlineHours: 24, ...post,
  });
  await worker.requestTask(task.id, "pick me");
  await requester.approve(task.id, worker.address);
  return { server, requester, worker, arbiter, task, attestSecret };
}

const deliverInput = { notes: "all done", artifacts: [{ name: "r.md", mime: "text/markdown", text: "# report" }] };

describe("SealCoveClient lock guard", () => {
  test("signs a ReceiveWithAuthorization bound to the locally computed agreement id", async () => {
    const { server, requester, worker, task } = await setup();
    expect((await worker.openBrief(task.id)).spec).toBe("secret spec");
    const out = await requester.lockAll(task.id);
    expect(out.state).toBe("working");
    expect(server.paymentHeaders).toHaveLength(2);
    const p = decodePaymentHeader(server.paymentHeaders[1]!);
    const a = p.payload.authorization;
    expect(getAddress(a.to)).toBe(ESCROW);
    expect(a.value).toBe("2000000");
    expect(a.nonce).toBe(out.milestones[1]!.agreementId!);
    const valid = await verifyTypedData({
      address: requester.address,
      signature: p.payload.signature as Hex,
      ...receiveAuthorizationTypedData(USDG, CHAIN_ID, a),
    });
    expect(valid).toBe(true);
  });

  test("B-16: approve refuses a server that records another wallet as the worker", async () => {
    const server = fakeServer({ tamper: { approvedWorker: OTHER } });
    const { requester, worker } = clients(server);
    const { task } = await requester.postTask({
      summary: "Fake task", category: "code", spec: "secret spec", acceptance: "tests pass", verifier: null,
      milestones: [{ title: "a", amountUsdg: "3" }], deadlineHours: 24,
    });
    await worker.requestTask(task.id, "pick me");
    await expect(requester.approve(task.id, worker.address)).rejects.toThrow(/instead of the chosen worker/);
  });

  test("B-16: lock refuses a task whose recorded worker is not the one the caller chose", async () => {
    const { server, requester, worker, task } = await setup();
    await expect(requester.lockMilestone(task.id, 0, { payee: OTHER })).rejects.toThrow(/not the worker .* that was chosen/);
    await expect(requester.lockAll(task.id, { payee: OTHER })).rejects.toThrow(/that was chosen/);
    expect(server.paymentHeaders).toHaveLength(0);
    await requester.lockAll(task.id, { payee: worker.address });
    expect(server.paymentHeaders).toHaveLength(2);
  });

  test("sign-in asks for the bearer token explicitly (the server keeps it out of browser responses otherwise)", async () => {
    const server = fakeServer();
    const seen: string[] = [];
    const spy = ((input: string | URL | Request, init?: RequestInit) => {
      seen.push(String(input));
      return server.fetch(input, init);
    }) as typeof fetch;
    const c = new SealCoveClient({ baseUrl: BASE, fetch: spy, account: privateKeyToAccount(REQUESTER_KEY), expect: pins });
    const { token } = await c.signIn();
    expect(token.length).toBeGreaterThan(16);
    expect(seen.some((u) => u.endsWith("/api/auth/verify?token=1"))).toBe(true);
  });

  test("refuses an offer whose payee is not the approved worker and sends no payment", async () => {
    const { server, requester, task } = await setup({ tamper: { payee: OTHER } });
    await expect(requester.lockMilestone(task.id, 0)).rejects.toThrow(/payee/);
    expect(server.paymentHeaders).toHaveLength(0);
  });

  test("refuses an offer that names a different arbiter or review window", async () => {
    const a = await setup({ tamper: { arbiter: OTHER } });
    await expect(a.requester.lockMilestone(a.task.id, 0)).rejects.toThrow(/arbiter/);
    expect(a.server.paymentHeaders).toHaveLength(0);
    const w = await setup({ tamper: { reviewWindow: 3600 } });
    await expect(w.requester.lockMilestone(w.task.id, 0)).rejects.toThrow(/reviewWindow/);
    expect(w.server.paymentHeaders).toHaveLength(0);
  });

  test("a client pinned to another arbiter refuses the lock", async () => {
    const { server, task } = await setup();
    const strict = new SealCoveClient({
      baseUrl: BASE, fetch: server.fetch, account: privateKeyToAccount(REQUESTER_KEY), expect: { ...pins, arbiter: OTHER },
    });
    await expect(strict.lockMilestone(task.id, 0)).rejects.toThrow(/agreement id|arbiter/);
    expect(server.paymentHeaders).toHaveLength(0);
  });

  test("refuses a lock above maxLockUsdg", async () => {
    const { server, task } = await setup();
    const capped = new SealCoveClient({
      baseUrl: BASE, fetch: server.fetch, account: privateKeyToAccount(REQUESTER_KEY), maxLockUsdg: "2.5", expect: pins,
    });
    await expect(capped.lockMilestone(task.id, 0)).rejects.toThrow(/amount/);
    expect(server.paymentHeaders).toHaveLength(0);
  });

  test("expect.arbiter is mandatory", () => {
    const server = fakeServer();
    // @ts-expect-error arbiter missing on purpose
    const bad = () => new SealCoveClient({ baseUrl: BASE, fetch: server.fetch, account: privateKeyToAccount(REQUESTER_KEY), expect: { escrow: ESCROW, usdg: USDG.address, chainId: CHAIN_ID } });
    expect(bad).toThrow(/arbiter/);
  });
});

describe("sealing-key signatures", () => {
  const stranger = deriveSealingKeys("0x" + "11".repeat(65) as Hex, OTHER);

  test("honest keys carry the owner's signature, and the arbiter's keys are served signed", async () => {
    const { server, arbiter, requester, worker, task } = await setup();
    await arbiter.registerArbiterKeys();
    expect(task.requesterKeySig).toBe(await requester.keyBinding());
    const req = (await requester.getTask(task.id)).requests[0]!;
    expect(req.workerKeySig).toBe(await worker.keyBinding());
    expect(server.calls.find((c) => c.path === "/api/arbiter/key")!.body.keySig).toBe(await arbiter.keyBinding());
  });

  test("a server that swaps the worker's key is caught before the brief is sealed, and nothing is approved", async () => {
    const server = fakeServer({ tamper: { workerKey: { key: stranger.x25519.pub, keyPq: stranger.pq.publicKey } } });
    const { requester, worker } = clients(server);
    const { task } = await requester.postTask({
      summary: "Fake task", category: "code", spec: "secret spec", acceptance: "tests pass", verifier: null,
      milestones: [{ title: "a", amountUsdg: "3" }], deadlineHours: 24,
    });
    await worker.requestTask(task.id, "pick me");
    await expect(requester.approve(task.id, worker.address)).rejects.toThrow(/do not match the signature of their wallet/);
    expect(server.calls.some((c) => c.path.endsWith("/approve"))).toBe(false);
  });

  test("dropping the post-quantum key from a signed binding is a mismatch, not a downgrade", async () => {
    // Same X25519 key, PQ key removed by the server: the signature covers both, so the downgrade is detected.
    const worker = new SealCoveClient({ baseUrl: BASE, fetch: fakeServer().fetch, account: privateKeyToAccount(WORKER_KEY), expect: pins });
    const server = fakeServer({ tamper: { workerKey: { key: (await worker.sealingKeys()).x25519.pub, keyPq: null } } });
    const c = clients(server);
    const { task } = await c.requester.postTask({
      summary: "Fake task", category: "code", spec: "secret spec", acceptance: "tests pass", verifier: null,
      milestones: [{ title: "a", amountUsdg: "3" }], deadlineHours: 24,
    });
    await c.worker.requestTask(task.id, "pick me");
    await expect(c.requester.approve(task.id, c.worker.address)).rejects.toThrow(/do not match the signature of their wallet/);
    expect(server.calls.some((x) => x.path.endsWith("/approve"))).toBe(false);
  });

  test("a server that swaps the requester's key is caught when the worker delivers", async () => {
    // The task is served to the worker with another requester key under the requester's original signature.
    const server = fakeServer({ tamper: { requesterKey: { key: stranger.x25519.pub, keyPq: stranger.pq.publicKey } } });
    const c = clients(server);
    const { task } = await c.requester.postTask({
      summary: "Fake task", category: "code", spec: "secret spec", acceptance: "tests pass", verifier: null,
      milestones: [{ title: "a", amountUsdg: "3" }], deadlineHours: 24,
    });
    await c.worker.requestTask(task.id, "pick me");
    await c.requester.approve(task.id, c.worker.address);
    await c.requester.lockAll(task.id);
    await expect(c.worker.deliver(task.id, 0, deliverInput)).rejects.toThrow(/do not match the signature of their wallet/);
    expect(server.calls.some((c2) => c2.path.endsWith("/deliver"))).toBe(false);
  });

  test("a swapped arbiter key stops a dispute from being sealed", async () => {
    const server = fakeServer({ tamper: { arbiterKey: { key: stranger.x25519.pub, keyPq: stranger.pq.publicKey } } });
    const c = clients(server);
    await c.arbiter.registerArbiterKeys();
    const { task } = await c.requester.postTask({
      summary: "Fake task", category: "code", spec: "secret spec", acceptance: "tests pass", verifier: null,
      milestones: [{ title: "a", amountUsdg: "3" }], deadlineHours: 24,
    });
    await c.worker.requestTask(task.id, "pick me");
    await c.requester.approve(task.id, c.worker.address);
    await c.requester.lockAll(task.id);
    await c.worker.deliver(task.id, 0, deliverInput);
    await expect(c.requester.dispute(task.id, 0, { reason: "tests do not pass" })).rejects.toThrow(/do not match the signature of their wallet/);
    expect(server.calls.some((x) => x.path.endsWith("/dispute"))).toBe(false);
  });

  /** A requester, a worker and a second task on one server whose served worker keys the test can change between approvals. */
  async function twoTasks(tamper: Tamper = {}) {
    const server = fakeServer({ tamper });
    const c = clients(server);
    const post = async () =>
      (
        await c.requester.postTask({
          summary: "Fake task", category: "code", spec: "secret spec", acceptance: "tests pass", verifier: null,
          milestones: [{ title: "a", amountUsdg: "3" }], deadlineHours: 24,
        })
      ).task;
    return { server, ...c, post, tamper };
  }
  const bindingFor = (worker: SealCoveClient, key: Hex, keyPq: Hex | null) =>
    worker.account.signTypedData(keyBindingTypedData(worker.address, key, keyPq));

  test("keys pinned on first sight are accepted again on the next task", async () => {
    const t = await twoTasks();
    for (let i = 0; i < 2; i++) {
      const task = await t.post();
      await t.worker.requestTask(task.id, "pick me");
      expect((await t.requester.approve(task.id, t.worker.address)).worker).toBe(t.worker.address);
    }
  });

  test("a validly signed but different key set (a replayed older binding) is refused until the pin is removed", async () => {
    const t = await twoTasks();
    const first = await t.post();
    await t.worker.requestTask(first.id, "pick me");
    await t.requester.approve(first.id, t.worker.address);

    // The worker really signed this key set once (for instance with another client); the server replays it.
    const old = deriveSealingKeys(`0x${"22".repeat(65)}` as Hex, t.worker.address);
    t.tamper.workerKey = { key: old.x25519.pub, keyPq: old.pq.publicKey, sig: await bindingFor(t.worker, old.x25519.pub, old.pq.publicKey) };
    const second = await t.post();
    await t.worker.requestTask(second.id, "pick me");
    await expect(t.requester.approve(second.id, t.worker.address)).rejects.toThrow(/differ from the ones this client pinned/);
    expect(t.server.calls.some((c) => c.path === `/api/tasks/${second.id}/approve`)).toBe(false);

    // After confirming with the owner, the pin is removed and the check passes: the approval now reaches the server (whose fake
    // records the worker's real key, which the SDK then reports as different from the one it sealed to).
    t.requester.forgetKeyPin(t.worker.address);
    await expect(t.requester.approve(second.id, t.worker.address)).rejects.toThrow(/recorded a different sealing key/);
    expect(t.server.calls.some((c) => c.path === `/api/tasks/${second.id}/approve`)).toBe(true);
  });

  test("a signed binding without the post-quantum key is a downgrade once the post-quantum key was seen", async () => {
    const t = await twoTasks();
    const first = await t.post();
    await t.worker.requestTask(first.id, "pick me");
    await t.requester.approve(first.id, t.worker.address);

    const keys = await t.worker.sealingKeys();
    t.tamper.workerKey = { key: keys.x25519.pub, keyPq: null, sig: await bindingFor(t.worker, keys.x25519.pub, null) }; // a real, older signature
    const second = await t.post();
    await t.worker.requestTask(second.id, "pick me");
    await expect(t.requester.approve(second.id, t.worker.address)).rejects.toThrow(/dropped its post-quantum key/);
  });

  test("a wallet that gains a post-quantum key (signed) is accepted and the pin moves up", async () => {
    const t = await twoTasks();
    const keys = await t.worker.sealingKeys();
    t.tamper.workerKey = { key: keys.x25519.pub, keyPq: null, sig: await bindingFor(t.worker, keys.x25519.pub, null) };
    const first = await t.post();
    await t.worker.requestTask(first.id, "pick me");
    await t.requester.approve(first.id, t.worker.address); // pinned without a post-quantum key

    t.tamper.workerKey = undefined; // the worker now publishes the full, signed set
    const second = await t.post();
    await t.worker.requestTask(second.id, "pick me");
    expect((await t.requester.approve(second.id, t.worker.address)).worker).toBe(t.worker.address);
    // and from now on losing it again is a downgrade
    t.tamper.workerKey = { key: keys.x25519.pub, keyPq: null, sig: await bindingFor(t.worker, keys.x25519.pub, null) };
    const third = await t.post();
    await t.worker.requestTask(third.id, "pick me");
    await expect(t.requester.approve(third.id, t.worker.address)).rejects.toThrow(/dropped its post-quantum key/);
  });

  test("an unsigned counterparty is refused by default and accepted only when signatures are not required", async () => {
    const server = fakeServer({ tamper: { dropKeySigs: true } });
    const opts = { baseUrl: BASE, fetch: server.fetch, expect: pins };
    const lenient = new SealCoveClient({ ...opts, account: privateKeyToAccount(REQUESTER_KEY), requireKeyBinding: false });
    const strict = new SealCoveClient({ ...opts, account: privateKeyToAccount(REQUESTER_KEY) });
    const worker = new SealCoveClient({ ...opts, account: privateKeyToAccount(WORKER_KEY) });
    const input = {
      summary: "Fake task", category: "code" as const, spec: "secret spec", acceptance: "tests pass", verifier: null,
      milestones: [{ title: "a", amountUsdg: "3" }], deadlineHours: 24,
    };
    const { task } = await lenient.postTask(input);
    await worker.requestTask(task.id, "pick me");
    await expect(strict.approve(task.id, worker.address)).rejects.toThrow(/has not signed its sealing keys/);
    expect((await lenient.approve(task.id, worker.address)).worker).toBe(worker.address);
  });
});

describe("post-quantum sealing", () => {
  test("derives both keys from one signature and publishes the PQ keys", async () => {
    const { requester, worker, task } = await setup();
    const keys = await requester.sealingKeys();
    const sig = await requester.account.signMessage({ message: sealingMessage(requester.address) });
    expect(keys.pq.publicKey).toBe(deriveSealingKeys(sig, requester.address).pq.publicKey);
    expect(task.requesterKeyPq).toBe(keys.pq.publicKey);
    expect(keys.pq.publicKey).toHaveLength(2 + 2432);
    const req = (await requester.getTask(task.id)).requests[0]!;
    expect(req.workerKeyPq).toBe((await worker.sealingKeys()).pq.publicKey);
  });

  test("briefs are v2 boxes sealed to the PQ key id", async () => {
    const { requester, worker, task } = await setup();
    const rBox = (await requester.getTask(task.id)).boxes.find((b) => b.kind === "brief-requester")!;
    const wBox = (await worker.getTask(task.id)).boxes.find((b) => b.kind === "brief-worker")!;
    expect(rBox.box.startsWith("sealcove-seal:v2|")).toBe(true);
    expect(wBox.box.startsWith("sealcove-seal:v2|")).toBe(true);
    expect(rBox.to).toBe(keyId((await requester.sealingKeys()).pq.publicKey));
    const workerKeys = await worker.sealingKeys();
    expect(() => openBoxAny(rBox.box, workerKeys)).toThrow(/different key/);
  });

  test("a worker without a PQ key still gets a readable v1 brief, and deliveries to a v1-only requester stay v1", async () => {
    const server = fakeServer();
    const { requester } = clients(server);
    const posted = (await requester.postTask({
      summary: "v1 worker", category: "code", spec: "secret spec", acceptance: "", milestones: [{ title: "a", amountUsdg: "1" }], deadlineHours: 24,
    })).task;
    const workerAcct = privateKeyToAccount(WORKER_KEY);
    const worker = new SealCoveClient({ baseUrl: BASE, fetch: server.fetch, account: workerAcct, expect: pins });
    // A legacy worker publishes only its X25519 key.
    const wk = await worker.sealingKeys();
    await (worker as unknown as { call: (m: string, p: string, o: unknown) => Promise<unknown> }).call("POST", `/api/tasks/${posted.id}/request`, {
      // A wallet without a PQ key signs `0x` in the post-quantum slot.
      body: { workerKey: wk.x25519.pub, workerKeySig: await workerAcct.signTypedData(keyBindingTypedData(worker.address, wk.x25519.pub, null)), pitch: "legacy" },
    });
    await requester.approve(posted.id, worker.address);
    const box = (await worker.getTask(posted.id)).boxes.find((b) => b.kind === "brief-worker")!;
    expect(box.box.startsWith("sealcove-seal:v1|")).toBe(true);
    expect((await worker.openBrief(posted.id)).spec).toBe("secret spec");
  });

  test("deliveries are v2 boxes the requester opens", async () => {
    const { requester, worker, task } = await setup();
    await requester.lockAll(task.id);
    await worker.deliver(task.id, 0, deliverInput);
    const [d] = await requester.openDeliveries(task.id);
    expect(d!.boxVersion).toBe(2);
    expect(d!.current).toBe(true);
    expect(d!.delivery.notes).toBe("all done");
  });
});

describe("delivery, review window and claim", () => {
  test("deliver signs EIP-712 Deliver over the receipt hash", async () => {
    const { server, requester, worker, task } = await setup();
    await requester.lockAll(task.id);
    const out = await worker.deliver(task.id, 0, deliverInput);
    const call = server.calls.find((c) => c.path.endsWith("/milestones/0/deliver"))!;
    const receipt = call.body.receipt as { artifactHash: Hex; note: string; verifier: null };
    const ok = await verifyTypedData({
      address: worker.address,
      signature: call.body.signature as Hex,
      ...deliverTypedData(CHAIN_ID, ESCROW, out.milestones[0]!.agreementId!, receiptHashOf(receipt), BigInt(call.body.validBefore as string)),
    });
    expect(ok).toBe(true);
    expect(out.milestones[0]!.status).toBe("delivered");
  });

  test("a redelivery with an identical receipt is refused locally; a changed one goes through", async () => {
    const { server, requester, worker, task } = await setup();
    await requester.lockAll(task.id);
    await worker.deliver(task.id, 0, deliverInput);
    await expect(worker.deliver(task.id, 0, deliverInput)).rejects.toThrow(/identical/);
    expect(server.calls.filter((c) => c.path.endsWith("/deliver"))).toHaveLength(1);
    const again = await worker.deliver(task.id, 0, { ...deliverInput, notes: "all done, fixed typo" });
    expect(again.milestones[0]!.deliveries).toBe(2);
  });

  test("postTask rejects an out-of-range review window and autoRelease without a verifier", async () => {
    const server = fakeServer();
    const { requester } = clients(server);
    const base = { summary: "s", category: "code" as const, spec: "x", acceptance: "", milestones: [{ title: "a", amountUsdg: "1" }], deadlineHours: 24 };
    await expect(requester.postTask({ ...base, reviewWindowHours: 0 })).rejects.toThrow(/reviewWindowHours/);
    await expect(requester.postTask({ ...base, reviewWindowHours: 337 })).rejects.toThrow(/reviewWindowHours/);
    const noVerifier = new SealCoveClient({
      baseUrl: BASE, fetch: server.fetch, account: privateKeyToAccount(REQUESTER_KEY), expect: { ...pins, verifier: null },
    });
    await expect(noVerifier.postTask({ ...base, autoRelease: true })).rejects.toThrow(/verifier/);
    expect(server.calls.filter((c) => c.path === "/api/tasks")).toHaveLength(0);
  });

  test("claim needs a delivered milestone; refund refuses delivered work", async () => {
    const { requester, worker, task } = await setup();
    await requester.lockAll(task.id);
    await expect(requester.claim(task.id, 0)).rejects.toThrow(/not delivered/);
    await worker.deliver(task.id, 0, deliverInput);
    await expect(requester.refund(task.id, 0)).rejects.toThrow(/never delivered/);
    expect((await requester.claim(task.id, 0)).milestones[0]!.status).toBe("released");
  });
});

describe("dispute", () => {
  async function disputed(reason = "tests do not pass") {
    const s = await setup();
    await s.arbiter.registerArbiterKeys();
    await s.requester.lockAll(s.task.id);
    await s.worker.deliver(s.task.id, 0, deliverInput);
    const after = await s.requester.dispute(s.task.id, 0, { reason });
    return { ...s, after };
  }

  test("seals brief + delivery + reason to the arbiter and signs Dispute", async () => {
    const { server, arbiter, requester, after, task } = await disputed();
    expect(after.milestones[0]!.status).toBe("disputed");
    const call = server.calls.find((c) => c.path.endsWith("/dispute"))!;
    const box = call.body.box as string;
    expect(box.startsWith("sealcove-seal:v2|")).toBe(true);
    expect(JSON.stringify(call.body)).not.toContain("tests do not pass");
    const ev = JSON.parse(new TextDecoder().decode(openBoxAny(box, await arbiter.sealingKeys()))) as DisputeEvidence;
    expect(ev.role).toBe("requester");
    if (ev.role !== "requester") throw new Error("unreachable");
    expect(ev.reason).toBe("tests do not pass");
    expect(ev.brief.spec).toBe("secret spec");
    expect(ev.delivery.notes).toBe("all done");
    expect(ev.agreementId).toBe(after.milestones[0]!.agreementId!);
    const requesterKeys = await requester.sealingKeys();
    expect(() => openBoxAny(box, requesterKeys)).toThrow(/different key/);
    expect(
      await verifyTypedData({
        address: requester.address,
        signature: call.body.signature as Hex,
        ...disputeTypedData(CHAIN_ID, ESCROW, after.milestones[0]!.agreementId!, receiptHashOf(after.milestones[0]!.receipt!), BigInt(call.body.validBefore as string)),
      }),
    ).toBe(true);
    expect(task.id).toBe(ev.taskId);
  });

  test("refuses to dispute before the arbiter published keys, or when the server swaps the arbiter", async () => {
    const s = await setup();
    await s.requester.lockAll(s.task.id);
    await s.worker.deliver(s.task.id, 0, deliverInput);
    await expect(s.requester.dispute(s.task.id, 0, { reason: "no" })).rejects.toThrow(/published sealing keys/);
    const swapped = await setup({ configArbiter: OTHER });
    await swapped.arbiter.registerArbiterKeys();
    await swapped.requester.lockAll(swapped.task.id);
    await swapped.worker.deliver(swapped.task.id, 0, deliverInput);
    await expect(swapped.requester.dispute(swapped.task.id, 0, { reason: "no" })).rejects.toThrow(/expected/);
    expect(s.server.calls.some((c) => c.path.endsWith("/dispute"))).toBe(false);
    expect(swapped.server.calls.some((c) => c.path.endsWith("/dispute"))).toBe(false);
  });

  test("validates the reason and the milestone state", async () => {
    const s = await setup();
    await s.arbiter.registerArbiterKeys();
    await s.requester.lockAll(s.task.id);
    await expect(s.requester.dispute(s.task.id, 0, { reason: "x" })).rejects.toThrow(/only a delivered/);
    await s.worker.deliver(s.task.id, 0, deliverInput);
    await expect(s.requester.dispute(s.task.id, 0, { reason: "" })).rejects.toThrow(/reason/);
    await expect(s.requester.dispute(s.task.id, 0, { reason: "y".repeat(501) })).rejects.toThrow(/500/);
    await expect(s.worker.dispute(s.task.id, 0, { reason: "x" })).rejects.toThrow(/only the requester/);
  });

  test("worker respond seals notes to the arbiter; only while disputed", async () => {
    const s = await setup();
    await s.arbiter.registerArbiterKeys();
    await s.requester.lockAll(s.task.id);
    await s.worker.deliver(s.task.id, 0, deliverInput);
    await expect(s.worker.respond(s.task.id, 0, { notes: "n" })).rejects.toThrow(/not disputed/);
    await s.requester.dispute(s.task.id, 0, { reason: "bad" });
    await s.worker.respond(s.task.id, 0, { notes: "it passes on my machine", artifacts: [{ name: "log.txt", mime: "text/plain", text: "ok" }] });
    const [c] = await s.arbiter.arbiterCases();
    expect(c!.evidence.map((e) => e.evidence?.role).sort()).toEqual(["requester", "worker"]);
    const w = c!.evidence.find((e) => e.evidence?.role === "worker")!.evidence!;
    if (w.role !== "worker") throw new Error("unreachable");
    expect(w.notes).toBe("it passes on my machine");
    expect(w.artifacts[0]!.name).toBe("log.txt");
  });

  test("arbiter endpoints are refused to other wallets", async () => {
    const s = await setup();
    await expect(s.requester.registerArbiterKeys()).rejects.toThrow(/403/);
    await expect(s.requester.arbiterCases()).rejects.toThrow(/403/);
  });

  test("resolve signs Resolve for the agreement id it recomputed, and refuses more than the milestone", async () => {
    const { server, arbiter, requester, task } = await disputed();
    await expect(arbiter.resolve(task.id, 0, "3.000001")).rejects.toThrow(/exceeds/);
    expect(server.calls.some((c) => c.path.endsWith("/resolve"))).toBe(false);
    const out = await arbiter.resolve(task.id, 0, "1.25");
    expect(out.milestones[0]!.status).toBe("split");
    const call = server.calls.find((c) => c.path.endsWith("/resolve"))!;
    expect(call.body.toPayeeAtomic).toBe("1250000");
    expect(
      await verifyTypedData({
        address: arbiter.address,
        signature: call.body.signature as Hex,
        ...resolveTypedData(CHAIN_ID, ESCROW, out.milestones[0]!.agreementId!, 1_250_000n, BigInt(call.body.validBefore as string)),
      }),
    ).toBe(true);
    await expect(requester.resolve(task.id, 0, "1")).rejects.toThrow(/not the pinned arbiter/);
  });

  test("every relayed signature carries a decimal validBefore about an hour out", async () => {
    const { server, arbiter, task } = await disputed();
    await arbiter.resolve(task.id, 0, "1");
    const now = Math.floor(Date.now() / 1000);
    for (const verb of ["deliver", "dispute", "resolve"]) {
      const vb = server.calls.find((c) => c.path.endsWith(`/${verb}`))!.body.validBefore;
      expect(typeof vb).toBe("string");
      expect(vb as string).toMatch(/^[0-9]+$/);
      expect(Number(vb) - now).toBeGreaterThan(3_500);
      expect(Number(vb) - now).toBeLessThanOrEqual(3_600);
    }
  });

  test("an evidence box naming another agreement or a forged brief is reported, not trusted", async () => {
    const { server, arbiter, task } = await disputed();
    const rec = (await arbiter.arbiterCases())[0]!;
    const keys = await arbiter.sealingKeys();
    const good = JSON.parse(new TextDecoder().decode(openBoxAny(boxOf(server, task.id), keys))) as DisputeEvidence;
    const forged = { ...good, brief: { ...good.brief, spec: "a different spec" } };
    const recipient = { pub: keys.x25519.pub, pqPub: keys.pq.publicKey };
    const swap = async (ev: unknown) => {
      const box = sealTo(JSON.stringify(ev), recipient);
      const cases = await arbiterCasesWith(arbiter, rec.task, box);
      return cases[0]!.evidence[0]!;
    };
    expect((await swap(forged)).problem).toMatch(/commitment/);
    expect((await swap({ ...good, agreementId: `0x${"11".repeat(32)}` })).problem).toMatch(/different agreement/);
    expect((await swap({ ...good, milestone: 1 })).problem).toMatch(/different task or milestone/);
    expect((await swap(good)).problem).toBeNull();
  });
});

describe("release", () => {
  test("a release signed before any delivery binds the zero receipt hash and does not verify for a later delivery", async () => {
    const s = await setup();
    await s.requester.lockAll(s.task.id);
    const out = await s.requester.release(s.task.id, 0);
    const call = s.server.calls.find((c) => c.path.endsWith("/release"))!;
    const agreementId = out.milestones[0]!.agreementId!;
    const validBefore = BigInt(call.body.validBefore as string);
    const check = (receiptHash: Hex) =>
      verifyTypedData({
        address: s.requester.address,
        signature: call.body.signature as Hex,
        ...releaseTypedData(CHAIN_ID, ESCROW, agreementId, out.worker!, receiptHash, validBefore),
      });
    expect(await check(zeroHash)).toBe(true);
    expect(await check(receiptHashOf({ artifactHash: `0x${"22".repeat(32)}`, verifier: null, note: "later" }))).toBe(false);
  });

  test("a release after delivery signs that delivery's receipt hash", async () => {
    const s = await setup();
    await s.requester.lockAll(s.task.id);
    await s.worker.deliver(s.task.id, 0, deliverInput);
    const out = await s.requester.release(s.task.id, 0);
    const call = s.server.calls.find((c) => c.path.endsWith("/release"))!;
    expect(
      await verifyTypedData({
        address: s.requester.address,
        signature: call.body.signature as Hex,
        ...releaseTypedData(CHAIN_ID, ESCROW, out.milestones[0]!.agreementId!, out.worker!, receiptHashOf(out.milestones[0]!.receipt!), BigInt(call.body.validBefore as string)),
      }),
    ).toBe(true);
  });
});

describe("auto-release attestation", () => {
  test("postTask returns the one-time secret only for autoRelease; attest sends the receipt hash as a bearer call", async () => {
    const plain = await setup();
    expect(plain.attestSecret).toBeNull();
    const s = await setup({}, { autoRelease: true, reviewWindowHours: 24 });
    expect(s.attestSecret).toBe(SECRET);
    expect(s.task.reviewWindowHours).toBe(24);
    await s.requester.lockAll(s.task.id);
    const delivered = await s.worker.deliver(s.task.id, 0, deliverInput);
    const receipt = delivered.milestones[0]!.receipt!;
    await expect(s.requester.attest(s.task.id, 0, "wrong")).rejects.toThrow(/401/);
    await expect(s.requester.attest(s.task.id, 0, SECRET, { artifactHash: `0x${"22".repeat(32)}` })).rejects.toThrow(/does not point/);
    const out = await s.requester.attest(s.task.id, 0, SECRET, { artifactHash: receipt.artifactHash });
    expect(out.milestones[0]!.status).toBe("released");
    const call = s.server.calls.filter((c) => c.path.endsWith("/attest")).at(-1)!;
    expect(call.auth).toBe(`Bearer ${SECRET}`);
    expect(call.body.receiptHash).toBe(receiptHashOf(receipt));
  });

  test("attest refuses a task without autoRelease", async () => {
    const s = await setup();
    await s.requester.lockAll(s.task.id);
    await s.worker.deliver(s.task.id, 0, deliverInput);
    await expect(s.requester.attest(s.task.id, 0, SECRET)).rejects.toThrow(/autoRelease/);
  });

  test("the lock offer of an autoRelease task must carry the pinned verifier", async () => {
    const server = fakeServer();
    const { requester, worker } = clients(server);
    const posted = (await requester.postTask({
      summary: "auto", category: "code", spec: "s", acceptance: "", milestones: [{ title: "a", amountUsdg: "1" }], deadlineHours: 24, autoRelease: true,
    })).task;
    await worker.requestTask(posted.id, "me");
    await requester.approve(posted.id, worker.address);
    const wrongVerifier = new SealCoveClient({
      baseUrl: BASE, fetch: server.fetch, account: privateKeyToAccount(REQUESTER_KEY), expect: { ...pins, verifier: OTHER },
    });
    await expect(wrongVerifier.lockMilestone(posted.id, 0)).rejects.toThrow(/agreement id|verifier/);
    expect(server.paymentHeaders).toHaveLength(0);
    expect((await requester.lockMilestone(posted.id, 0)).task.milestones[0]!.status).toBe("locked");
  });
});

function boxOf(server: { calls: { path: string; body: Record<string, unknown> }[] }, taskId: string): string {
  const call = server.calls.find((c) => c.path === `/api/tasks/${taskId}/milestones/0/dispute`)!;
  return call.body.box as string;
}

/** Calls the arbiter's cases endpoint but with a substituted requester evidence box. */
async function arbiterCasesWith(arbiter: SealCoveClient, task: PublicTask, box: string) {
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const forged = new SealCoveClient({
    baseUrl: BASE,
    account: arbiter.account,
    expect: pins,
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/arbiter/cases") {
        return json({ cases: [{ taskId: task.id, milestone: 0, openedAt: 2, expiresAt: 3, evidence: [{ side: "requester", hash: boxHash(box), box }] }] });
      }
      if (url.pathname === `/api/tasks/${task.id}`) return json({ task, role: "viewer", boxes: [], requests: [] });
      if (url.pathname === "/api/auth/nonce") return json({ nonce: "a1b2c3d4e5f6g7h8" });
      if (url.pathname === "/api/auth/verify") return json({ address: arbiter.address, token: "t" });
      return new Response("{}", { status: 404 });
    }) as typeof fetch,
  });
  return forged.arbiterCases();
}

describe("public read endpoints", () => {
  const seen: string[] = [];
  const spy = (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return new Response(JSON.stringify({ items: [], counts: { all: 0 }, nextCursor: null, agents: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const c = () => new SealCoveClient({ baseUrl: BASE, fetch: spy, account: privateKeyToAccount(REQUESTER_KEY), expect: pins });

  test("finished() builds the query and sends no credentials", async () => {
    seen.length = 0;
    await c().finished({ result: "paid", limit: 10, cursor: "1797000000.abc" });
    await c().finished();
    expect(seen[0]).toBe(`${BASE}/api/finished?result=paid&limit=10&cursor=1797000000.abc`);
    expect(seen[1]).toBe(`${BASE}/api/finished`);
  });

  test("reputation() and reputationOf() hit the public routes; a malformed agent id never reaches the network", async () => {
    seen.length = 0;
    await c().reputation();
    await c().reputationOf(26739n);
    expect(seen).toEqual([`${BASE}/api/reputation`, `${BASE}/api/reputation/26739`]);
    expect(() => c().reputationOf("1; drop")).toThrow(/agentId/);
    expect(() => c().reputationOf(-1)).toThrow(/agentId/);
    expect(seen).toHaveLength(2);
  });
});

describe("holder vote", () => {
  const week = { start: 1_797_033_600, end: 1_797_638_400 };
  function voteServer(token: unknown) {
    const seen: { method: string; path: string; auth: string | null; body: unknown }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const auth = new Headers(init?.headers).get("authorization");
      seen.push({ method, path: url.pathname, auth, body: init?.body ? JSON.parse(String(init.body)) : null });
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url.pathname === "/api/config") return json({ token });
      if (url.pathname === "/api/auth/nonce") return json({ nonce: "a1b2c3d4e5f6g7h8" });
      if (url.pathname === "/api/auth/verify") return json({ address: privateKeyToAccount(REQUESTER_KEY).address, token: "t0k" });
      if (url.pathname === "/api/vote" && method === "GET") return json({ ballot: [], week, voters: 3, results: [], yourVote: null, isHolder: true });
      if (url.pathname === "/api/vote") return json({ week, yourVote: "design-brand" });
      return json({ error: "no such API route" }, 404);
    }) as typeof fetch;
    const client = new SealCoveClient({ baseUrl: BASE, fetch: fetchImpl, account: privateKeyToAccount(REQUESTER_KEY), expect: pins });
    return { client, seen };
  }

  test("getVote and vote are signed-in calls; vote sends the choice", async () => {
    const { client, seen } = voteServer({ symbol: "SEAL" });
    expect((await client.getVote()).voters).toBe(3);
    expect(await client.vote("design-brand")).toEqual({ week, yourVote: "design-brand" });
    const calls = seen.filter((s) => s.path === "/api/vote");
    expect(calls.map((c) => `${c.method} ${c.auth}`)).toEqual(["GET Bearer t0k", "POST Bearer t0k"]);
    expect(calls[1]!.body).toEqual({ choice: "design-brand" });
    expect(() => client.vote("")).toThrow(/choice/);
  });

  test("isHolder asks the server only when the deployment has a token", async () => {
    const on = voteServer({ symbol: "SEAL" });
    expect(await on.client.isHolder()).toBe(true);
    const off = voteServer(null);
    expect(await off.client.isHolder()).toBe(false);
    expect(off.seen.some((s) => s.path === "/api/vote")).toBe(false);
  });
});

describe("event feed", () => {
  type Step = { status: number; body: unknown };
  function feedServer(steps: Step[]) {
    const seen: { search: string; auth: string | null; aborted: boolean }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url.pathname === "/api/auth/nonce") return json({ nonce: "a1b2c3d4e5f6g7h8" });
      if (url.pathname === "/api/auth/verify") return json({ address: privateKeyToAccount(REQUESTER_KEY).address, token: "t0k" });
      if (url.pathname !== "/api/events") return json({ error: "no such API route" }, 404);
      seen.push({ search: url.search, auth: new Headers(init?.headers).get("authorization"), aborted: init?.signal?.aborted ?? false });
      const step = steps.shift() ?? { status: 200, body: { events: [], next: "0" } };
      return json(step.body, step.status);
    }) as typeof fetch;
    const client = new SealCoveClient({ baseUrl: BASE, fetch: fetchImpl, account: privateKeyToAccount(REQUESTER_KEY), expect: pins });
    return { client, seen };
  }
  const ev = (n: number) => ({ id: `evt_${n}`, type: "task.approved" });

  test("events builds the query from what is given and returns the page as is", async () => {
    const { client, seen } = feedServer([{ status: 200, body: { events: [ev(1)], next: "1" } }, { status: 200, body: { events: [], next: "1" } }]);
    expect<unknown>(await client.events()).toEqual({ events: [ev(1)], next: "1" });
    await client.events({ after: "1", limit: 20, wait: 5 });
    expect(seen.map((s) => s.search)).toEqual(["", "?after=1&limit=20&wait=5"]);
    expect(seen.every((s) => s.auth === "Bearer t0k")).toBe(true);
  });

  test("watchEvents yields each event once, in order, resuming from the server's cursor, and stops on abort", async () => {
    const { client, seen } = feedServer([
      { status: 200, body: { events: [ev(1), ev(2)], next: "2" } },
      { status: 200, body: { events: [], next: "2" } }, // a wait that timed out
      { status: 200, body: { events: [ev(3)], next: "3" } },
    ]);
    const stop = new AbortController();
    const got: string[] = [];
    for await (const e of client.watchEvents({ after: "0", signal: stop.signal })) {
      got.push(e.id);
      if (e.id === "evt_3") stop.abort();
    }
    expect(got).toEqual(["evt_1", "evt_2", "evt_3"]);
    expect(seen.map((s) => s.search)).toEqual(["?after=0&wait=25", "?after=2&wait=25", "?after=2&wait=25"]);
  });

  test("watchEvents rides out a 503 with the same cursor, but a refused cursor ends it with the error", async () => {
    const { client, seen } = feedServer([
      { status: 200, body: { events: [ev(5)], next: "5" } },
      { status: 503, body: { error: "the server is restarting" } },
      { status: 200, body: { events: [ev(6)], next: "6" } },
      { status: 400, body: { error: "after must be the next cursor of an earlier response" } },
    ]);
    const got: string[] = [];
    const err = await (async () => {
      for await (const e of client.watchEvents()) got.push(e.id);
    })().catch((e: unknown) => e);
    if (!(err instanceof SealCoveError)) throw err;
    expect(err.status).toBe(400);
    expect(got).toEqual(["evt_5", "evt_6"]);
    expect(seen.map((s) => s.search)).toEqual(["?wait=25", "?after=5&wait=25", "?after=5&wait=25", "?after=6&wait=25"]);
  });
});

describe("webhooks", () => {
  const info: WebhookInfo = {
    url: "https://hooks.example/sealcove",
    active: true,
    createdAt: 1_800_000_000,
    failures: 0,
    lastOkAt: null,
    lastError: null,
    deactivatedAt: null,
    previousSecretValidUntil: null,
    events: ["milestone.released"],
    availableEvents: ["milestone.released", "task.approved"],
  };

  function webhookServer(registered: boolean) {
    const seen: { method: string; path: string; search: string; auth: string | null; body: unknown }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const auth = new Headers(init?.headers).get("authorization");
      seen.push({ method, path: url.pathname, search: url.search, auth, body: init?.body ? JSON.parse(String(init.body)) : null });
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url.pathname === "/api/config") return json({});
      if (url.pathname === "/api/auth/nonce") return json({ nonce: "a1b2c3d4e5f6g7h8" });
      if (url.pathname === "/api/auth/verify") return json({ address: privateKeyToAccount(REQUESTER_KEY).address, token: "t0k" });
      if (auth !== "Bearer t0k") return json({ error: "not signed in" }, 401);
      if (url.pathname === "/api/webhook" && method === "GET") return json(registered ? info : { url: null });
      if (url.pathname === "/api/webhook") {
        const sent = JSON.parse(String(init!.body));
        return json({ url: sent.url, secret: "whsec_abc", secretShownOnce: true, previousSecretValidUntil: null, signature: "x", events: sent.events ?? info.availableEvents, availableEvents: info.availableEvents });
      }
      if (url.pathname === "/api/webhook/test") return registered ? json({ ok: false, status: 500, error: "endpoint answered 500" }) : json({ error: "no webhook is registered for this wallet" }, 404);
      if (url.pathname === "/api/webhook/deliveries") return json({ deliveries: [], nextBefore: null });
      if (url.pathname === "/api/webhook/redeliver") return json({ ok: true, id: JSON.parse(String(init!.body)).id, queued: true });
      if (url.pathname === "/api/webhook/delete") return json({ ok: true, removed: registered });
      return json({ error: "no such API route" }, 404);
    }) as typeof fetch;
    const client = new SealCoveClient({ baseUrl: BASE, fetch: fetchImpl, account: privateKeyToAccount(REQUESTER_KEY), expect: pins });
    return { client, seen };
  }

  test("getWebhook returns the endpoint, or null when none is registered", async () => {
    expect(await webhookServer(true).client.getWebhook()).toEqual(info);
    expect(await webhookServer(false).client.getWebhook()).toBeNull();
  });

  test("setWebhook sends url and events and returns the one-time secret; omitted events are not sent", async () => {
    const { client, seen } = webhookServer(false);
    const all = await client.setWebhook({ url: info.url });
    expect(all.secret).toBe("whsec_abc");
    expect(all.events).toEqual(info.availableEvents);
    const some = await client.setWebhook({ url: info.url, events: ["task.approved"] });
    expect(some.events).toEqual(["task.approved"]);
    const posts = seen.filter((s) => s.method === "POST" && s.path === "/api/webhook");
    expect(posts.map((p) => p.body)).toEqual([{ url: info.url }, { url: info.url, events: ["task.approved"] }]);
    expect(posts.every((p) => p.auth === "Bearer t0k")).toBe(true);
    expect(() => client.setWebhook({ url: "" })).toThrow(/url/);
  });

  test("testWebhook reports a failing endpoint without throwing, and surfaces a missing webhook as SealCoveError", async () => {
    expect(await webhookServer(true).client.testWebhook()).toEqual({ ok: false, status: 500, error: "endpoint answered 500" });
    const err = await webhookServer(false).client.testWebhook().catch((e: unknown) => e);
    if (!(err instanceof SealCoveError)) throw err;
    expect(err.status).toBe(404);
    expect(err.serverMessage).toMatch(/no webhook/);
  });

  test("webhookDeliveries builds the query from the filters given", async () => {
    const { client, seen } = webhookServer(true);
    await client.webhookDeliveries();
    await client.webhookDeliveries({ limit: 20, status: "failed", before: 99 });
    const calls = seen.filter((s) => s.path === "/api/webhook/deliveries");
    expect(calls.map((c) => c.search)).toEqual(["", "?limit=20&status=failed&before=99"]);
    expect(calls.every((c) => c.method === "GET" && c.auth === "Bearer t0k")).toBe(true);
  });

  test("redeliverWebhook posts the id; a malformed id never reaches the network", async () => {
    const { client, seen } = webhookServer(true);
    expect(await client.redeliverWebhook("evt_12")).toEqual({ ok: true, id: "evt_12", queued: true });
    expect(seen.find((s) => s.path === "/api/webhook/redeliver")!.body).toEqual({ id: "evt_12" });
    const before = seen.length;
    for (const bad of ["", "12", "evt_", "evt_1x", "../evt_1"]) expect(() => client.redeliverWebhook(bad)).toThrow(/event id/);
    expect(seen.length).toBe(before);
  });

  test("deleteWebhook posts to the delete route", async () => {
    const { client, seen } = webhookServer(true);
    expect(await client.deleteWebhook()).toEqual({ ok: true, removed: true });
    const call = seen.find((s) => s.path === "/api/webhook/delete")!;
    expect(call.method).toBe("POST");
    expect(call.auth).toBe("Bearer t0k");
  });
});
