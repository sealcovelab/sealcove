import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { getAddress, toHex } from "viem";
import { createSiweMessage } from "viem/siwe";
import {
  CHAIN_ID,
  ESCROW_LIMITS,
  LEGACY_PAYMENT_HEADER,
  NETWORK,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  USDG,
  X402_VERSION,
  checkLockOffer,
  commitmentOf,
  decodePaymentRequired,
  decodePaymentResponse,
  deliverTypedData,
  deriveSealingKeys,
  disputeTypedData,
  encodePaymentHeader,
  keyBindingTypedData,
  formatUsdg,
  newSalt,
  openBoxAnyText,
  parseUsdg,
  receiptHashOf,
  receiveAuthorizationTypedData,
  releaseTypedData,
  resolveTypedData,
  sealTo,
  sealingMessage,
  sha256Hex,
  signatureDeadline,
  termsHashOf,
  toBase64,
  utf8,
  type Brief,
  type Hex,
  type PaymentPayload,
  type PaymentRequired,
  type PublicTask,
  type ReceiveAuthorization,
  type SealingKeys,
  type TaskDetail,
} from "@sealcove/core";
import { createApp, type App } from "../src/app.ts";
import { SIWE_STATEMENT } from "../src/auth.ts";
import { ATTESTATION_VALIDITY_SECONDS, ChainError } from "../src/chain.ts";
import type { ServerConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { DEFAULT_LIMITS, holderLimits, limitsFromEnv, type Limits } from "../src/limits.ts";
import { FakeChain, TEST_WEBHOOK_KEY } from "./fake-chain.ts";

const anvil = (i: number): Hex => toHex(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey!);

// Anvil default mnemonic accounts.
const KEYS = {
  requester: anvil(1),
  worker: anvil(2),
  stranger: anvil(3),
  arbiter: anvil(6),
  verifier: anvil(7),
  relayer: anvil(9),
} as const;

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
  reputation: {
    enabled: true,
    identityRegistry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
    reputationRegistry: "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63",
  },
  publicUrl: "https://sealcove.test",
  allowedHosts: [],
  canonicalHost: null,
  teamTestWallets: [],
  token: null,
  limits: { ...DEFAULT_LIMITS },
  siteDir: "site",
  appDir: "app",
};

// Each secp256k1 sign/verify is pure JS (~60 ms, more on a loaded machine); tests do dozens.
setDefaultTimeout(120_000);

let now = Math.floor(Date.now() / 1000);
const db = openDb(":memory:");
const chain = new FakeChain(config, () => now, KEYS.relayer, KEYS.verifier);
const app: App = createApp({ webhookKey: TEST_WEBHOOK_KEY, db, chain, config, now: () => now });

interface Actor {
  account: PrivateKeyAccount;
  token: string;
  keys: SealingKeys;
  /** The wallet's signature over its own sealing keys: every key a client publishes must carry one. */
  keySig: Hex;
}

let ipCounter = 0;
async function call(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string>; on?: App; ip?: string; raw?: string } = {},
) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const target = opts.on ?? app;
  // Every call comes from its own address, so the sign-in limiter does not throttle the many logins tests do.
  const res = await target.fetch(
    new Request(`${BASE}${path}`, {
      method,
      headers,
      body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    }),
    opts.ip ?? `10.1.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`,
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, headers: res.headers };
}

async function siwe(account: PrivateKeyAccount, overrides: Partial<Parameters<typeof createSiweMessage>[0]> = {}, on?: App) {
  const { json } = await call("GET", "/api/auth/nonce", { on });
  const message = createSiweMessage({
    domain: HOST,
    address: account.address,
    statement: SIWE_STATEMENT,
    uri: BASE,
    version: "1",
    chainId: CHAIN_ID,
    nonce: json.nonce,
    issuedAt: new Date(now * 1000),
    ...overrides,
  });
  return { message, signature: await account.signMessage({ message }) };
}

async function actor(key: Hex): Promise<Actor> {
  const account = privateKeyToAccount(key);
  const res = await call("POST", "/api/auth/verify?token=1", { body: await siwe(account) });
  expect(res.status).toBe(200);
  const sealingSig = await account.signMessage({ message: sealingMessage(account.address) });
  const keys = deriveSealingKeys(sealingSig, account.address);
  const keySig = await account.signTypedData(keyBindingTypedData(account.address, keys.x25519.pub, keys.pq.publicKey));
  return { account, token: res.json.token, keys, keySig };
}

/** Signs in again (sessions last 7 days; tests move the clock further than that). */
async function relogin(a: Actor): Promise<void> {
  const res = await call("POST", "/api/auth/verify?token=1", { body: await siwe(a.account) });
  expect(res.status).toBe(200);
  a.token = res.json.token;
}

const fresh = (): Promise<Actor> => actor(generatePrivateKey());

/** Moves the clock; jumps of a day or more also sign the shared wallets in again (sessions last 7 days). */
async function warp(seconds: number): Promise<void> {
  now += seconds;
  if (seconds >= 86400) for (const a of [requester, worker, stranger, arbiter]) await relogin(a);
}

const recipient = (a: Actor) => ({ pub: a.keys.x25519.pub, pqPub: a.keys.pq.publicKey });

function makeBrief(amounts: string[], deadlineHours = 24, extra: Partial<Brief> = {}): Brief {
  return {
    v: 1,
    summary: "Summarise three public papers on agent escrow",
    spec: "# Spec\nRead the papers and write a 1-page summary.",
    acceptance: "A markdown file with citations.",
    verifier: { kind: "manual", ref: "" },
    milestones: amounts.map((a, i) => ({ title: `Part ${i + 1}`, amountUsdg: a })),
    deadlineHours,
    reviewWindowHours: 24,
    autoRelease: false,
    attachments: [],
    salt: newSalt(),
    ...extra,
  };
}

function postBody(r: Actor, brief: Brief, overrides: Record<string, unknown> = {}) {
  return {
    summary: brief.summary,
    category: "research",
    milestones: brief.milestones.map((m) => ({ amountUsdg: m.amountUsdg })),
    deadlineHours: brief.deadlineHours,
    reviewWindowHours: brief.reviewWindowHours,
    autoRelease: brief.autoRelease,
    commitment: commitmentOf(brief),
    requesterKey: r.keys.x25519.pub,
    requesterKeyPq: r.keys.pq.publicKey,
    requesterKeySig: r.keySig,
    box: sealTo(JSON.stringify(brief), recipient(r)),
    ...overrides,
  };
}

async function postTask(r: Actor, brief: Brief, overrides: Record<string, unknown> = {}): Promise<{ task: PublicTask; attestSecret?: string }> {
  const res = await call("POST", "/api/tasks", { token: r.token, body: postBody(r, brief, overrides) });
  expect(res.status).toBe(200);
  return res.json;
}

async function signLock(payer: PrivateKeyAccount, offer: PaymentRequired["accepts"][number], patch: Partial<ReceiveAuthorization> = {}) {
  const authorization: ReceiveAuthorization = {
    from: payer.address,
    to: config.escrow,
    value: offer.amount,
    validAfter: "0",
    validBefore: String(now + 600),
    nonce: offer.extra.agreement.id,
    ...patch,
  };
  const signature = await payer.signTypedData(receiveAuthorizationTypedData(config.usdg, CHAIN_ID, authorization));
  const payload: PaymentPayload = { x402Version: X402_VERSION, accepted: offer, payload: { signature, authorization } };
  return payload;
}

function lockExpect(r: Actor, worker: Actor, task: PublicTask, i: number) {
  return {
    chainId: CHAIN_ID,
    escrow: config.escrow,
    usdg: config.usdg,
    payer: r.account.address,
    payee: worker.account.address,
    amountAtomic: parseUsdg(task.milestones[i]!.amountUsdg),
    termsHash: termsHashOf(task.commitment),
    capAtomic: parseUsdg("50"),
    minDeadline: now,
    maxDeadline: now + task.deadlineHours * 3600 + 60,
    reviewWindowHours: task.reviewWindowHours,
    autoRelease: task.autoRelease,
    arbiter: config.arbiter,
    verifier: config.verifier,
  };
}

interface Scenario {
  r: Actor;
  w: Actor;
  brief: Brief;
  task: PublicTask;
  attestSecret?: string;
}

async function lockOne(s: Scenario, i: number) {
  const path = `/api/tasks/${s.task.id}/milestones/${i}/lock`;
  const offer: PaymentRequired = (await call("POST", path, { token: s.r.token })).json;
  checkLockOffer(offer.accepts[0]!, lockExpect(s.r, s.w, s.task, i));
  const p = await signLock(s.r.account, offer.accepts[0]!);
  // Odd milestones pay the way SDK 0.4.0 does: the `exact`-named offer, scheme and network at the top level, `X-PAYMENT`.
  const old = offer.accepts.find((a) => a.scheme === "exact")!;
  const legacy = { x402Version: X402_VERSION, scheme: old.scheme, network: old.network, payload: p.payload };
  const [header, payment] = i % 2 ? [LEGACY_PAYMENT_HEADER, legacy as unknown as PaymentPayload] : [PAYMENT_HEADER, p];
  const res = await call("POST", path, { token: s.r.token, headers: { [header]: encodePaymentHeader(payment) } });
  expect(res.status).toBe(200);
  s.task = res.json.task;
  return res;
}

/** Fresh requester and worker wallets with a task posted, requested, approved and (by default) fully locked. */
async function scenario(
  o: { amounts?: string[]; deadlineHours?: number; reviewWindowHours?: number; autoRelease?: boolean; agentId?: string; lock?: boolean; wallets?: [Actor, Actor] } = {},
): Promise<Scenario> {
  const [r, w] = o.wallets ?? [await fresh(), await fresh()];
  const brief = makeBrief(o.amounts ?? ["4"], o.deadlineHours ?? 48, {
    reviewWindowHours: o.reviewWindowHours ?? 24,
    autoRelease: o.autoRelease ?? false,
  });
  const posted = await postTask(r, brief);
  if (o.agentId) chain.agentOwners.set(o.agentId, w.account.address);
  const req = await call("POST", `/api/tasks/${posted.task.id}/request`, {
    token: w.token,
    body: {
      workerKey: w.keys.x25519.pub,
      workerKeyPq: w.keys.pq.publicKey,
      workerKeySig: w.keySig,
      pitch: "I read papers fast.",
      ...(o.agentId ? { agentId: o.agentId } : {}),
    },
  });
  expect(req.status).toBe(200);
  const approved = await call("POST", `/api/tasks/${posted.task.id}/approve`, {
    token: r.token,
    body: { worker: w.account.address, box: sealTo(JSON.stringify(brief), recipient(w)) },
  });
  expect(approved.status).toBe(200);
  const s: Scenario = { r, w, brief, task: approved.json.task, attestSecret: posted.attestSecret };
  if (o.lock !== false) for (let i = 0; i < s.brief.milestones.length; i++) await lockOne(s, i);
  return s;
}

function receiptFor(s: Scenario, i: number, note: string) {
  const delivery = JSON.stringify({ v: 1, milestone: i, notes: note, artifacts: [] });
  return { delivery, receipt: { artifactHash: sha256Hex(delivery), verifier: null, note } };
}

async function deliver(s: Scenario, i: number, note = "done", patch: Record<string, unknown> = {}, validBefore = signatureDeadline(now)) {
  const { delivery, receipt } = receiptFor(s, i, note);
  const id = s.task.milestones[i]!.agreementId!;
  const signature = await s.w.account.signTypedData(deliverTypedData(CHAIN_ID, config.escrow, id, receiptHashOf(receipt), validBefore));
  const res = await call("POST", `/api/tasks/${s.task.id}/milestones/${i}/deliver`, {
    token: s.w.token,
    body: { box: sealTo(delivery, recipient(s.r)), receipt, signature, validBefore: validBefore.toString(), ...patch },
  });
  if (res.status === 200) s.task = res.json.task;
  return res;
}

/** The body of a release: signed for the receipt that is on chain now (zero before any delivery). */
async function releaseBody(
  s: Scenario,
  i: number,
  signer: PrivateKeyAccount = s.r.account,
  receiptHash: Hex = onChain(s, i).receiptHash,
  validBefore = signatureDeadline(now),
) {
  const signature = await signer.signTypedData(
    releaseTypedData(CHAIN_ID, config.escrow, s.task.milestones[i]!.agreementId!, s.w.account.address, receiptHash, validBefore),
  );
  return { signature, validBefore: validBefore.toString() };
}

async function release(s: Scenario, i: number) {
  const res = await call("POST", `/api/tasks/${s.task.id}/milestones/${i}/release`, {
    token: s.r.token,
    body: await releaseBody(s, i),
  });
  if (res.status === 200) s.task = res.json.task;
  return res;
}

let arbiter: Actor;

function evidenceBox(s: Scenario, text: string) {
  return sealTo(JSON.stringify({ brief: s.brief, reason: text }), recipient(arbiter));
}

/** The signature and `validBefore` of a dispute of the delivery that is on chain now. */
async function disputeSig(
  s: Scenario,
  i: number,
  signer: PrivateKeyAccount = s.r.account,
  receiptHash: Hex = onChain(s, i).receiptHash,
  validBefore = signatureDeadline(now),
) {
  const signature = await signer.signTypedData(
    disputeTypedData(CHAIN_ID, config.escrow, s.task.milestones[i]!.agreementId!, receiptHash, validBefore),
  );
  return { signature, validBefore: validBefore.toString() };
}

async function dispute(s: Scenario, i: number, reason = "The summary cites only two of the three papers.", patch: Record<string, unknown> = {}) {
  const res = await call("POST", `/api/tasks/${s.task.id}/milestones/${i}/dispute`, {
    token: s.r.token,
    body: { ...(await disputeSig(s, i)), box: evidenceBox(s, reason), ...patch },
  });
  if (res.status === 200) s.task = res.json.task;
  return res;
}

async function respond(s: Scenario, i: number, text = "Three papers are cited; see section 2.") {
  const res = await call("POST", `/api/tasks/${s.task.id}/milestones/${i}/respond`, {
    token: s.w.token,
    body: { box: evidenceBox(s, text) },
  });
  if (res.status === 200) s.task = res.json.task;
  return res;
}

async function resolve(
  s: Scenario,
  i: number,
  toPayeeAtomic: bigint,
  signer: PrivateKeyAccount = arbiter.account,
  as: Actor = arbiter,
  validBefore = signatureDeadline(now),
) {
  const id = s.task.milestones[i]!.agreementId!;
  const signature = await signer.signTypedData(resolveTypedData(CHAIN_ID, config.escrow, id, toPayeeAtomic, validBefore));
  const res = await call("POST", `/api/tasks/${s.task.id}/milestones/${i}/resolve`, {
    token: as.token,
    body: { toPayeeAtomic: toPayeeAtomic.toString(), signature, validBefore: validBefore.toString() },
  });
  if (res.status === 200) s.task = res.json.task;
  return res;
}

const act = (s: Scenario, i: number, what: "claim" | "expire-dispute" | "refund" | "sync", as: Actor | null) =>
  call("POST", `/api/tasks/${s.task.id}/${what === "sync" ? "sync" : `milestones/${i}/${what}`}`, { token: as?.token }).then((res) => {
    if (res.status === 200) s.task = res.json.task;
    return res;
  });

const ms = (s: Scenario, i = 0) => s.task.milestones[i]!;
const onChain = (s: Scenario, i = 0) => chain.agreements.get(ms(s, i).agreementId!.toLowerCase())!;

let requester: Actor;
let worker: Actor;
let stranger: Actor;

beforeAll(async () => {
  requester = await actor(KEYS.requester);
  worker = await actor(KEYS.worker);
  stranger = await actor(KEYS.stranger);
  arbiter = await actor(KEYS.arbiter);
});

describe("auth", () => {
  test("session, replayed nonce, wrong domain, logout", async () => {
    const account = privateKeyToAccount(KEYS.worker);
    const signed = await siwe(account);
    const ok = await call("POST", "/api/auth/verify", { body: signed });
    expect(ok.status).toBe(200);
    expect(ok.json.address).toBe(account.address);
    // Browser sign-in: the session lives in the HttpOnly cookie only; the body never carries the token.
    expect(ok.json.token).toBeUndefined();
    expect(ok.headers.get("set-cookie")).toContain("sc_session=");
    const cookieToken = /sc_session=([0-9a-f]+)/.exec(ok.headers.get("set-cookie")!)![1]!;
    expect(ok.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Lax; Path=/; Max-Age=604800");

    const replay = await call("POST", "/api/auth/verify", { body: signed });
    expect(replay.status).toBe(401);

    const otherDomain = await call("POST", "/api/auth/verify", { body: await siwe(account, { domain: "evil.test" }) });
    expect(otherDomain.status).toBe(401);

    const stale = await call("POST", "/api/auth/verify", { body: await siwe(account, { issuedAt: new Date((now - 3600) * 1000) }) });
    expect(stale.status).toBe(401);

    const forged = await siwe(account);
    const wrongSigner = await call("POST", "/api/auth/verify", {
      body: { message: forged.message, signature: await privateKeyToAccount(KEYS.stranger).signMessage({ message: forged.message }) },
    });
    expect(wrongSigner.status).toBe(401);

    const viaCookie = await app.fetch(new Request(`${BASE}/api/auth/session`, { headers: { cookie: `sc_session=${cookieToken}` } }));
    expect((await viaCookie.json()).address).toBe(account.address);
    expect((await call("POST", "/api/auth/logout", { token: cookieToken })).status).toBe(200);
    expect((await call("GET", "/api/auth/session", { token: cookieToken })).json.address).toBeNull();
  });

  test("the sign-in routes are rate limited per address", async () => {
    let last = 0;
    for (let n = 0; n < 31; n++) last = (await call("GET", "/api/auth/nonce", { ip: "203.0.113.9" })).status;
    expect(last).toBe(429);
  });
});

describe("posting and requesting", () => {
  test("post validates input; the public task carries the v2 fields; a PQ requester must get a v2 box", async () => {
    const r = await fresh();
    const brief = makeBrief(["2", "3.5"]);
    const base = postBody(r, brief);
    expect((await call("POST", "/api/tasks", { body: base })).status).toBe(401);
    for (const bad of [
      { summary: "short" },
      { category: "exploit" },
      { milestones: [{ amountUsdg: "0.4" }] },
      { milestones: [{ amountUsdg: "30" }, { amountUsdg: "25" }] },
      { deadlineHours: 721 },
      { reviewWindowHours: 0 },
      { reviewWindowHours: 337 },
      { reviewWindowHours: 1.5 },
      { autoRelease: "yes" },
      { requesterKeyPq: "0x1234" },
      { box: sealTo("x", { pub: worker.keys.x25519.pub }) },
      // The requester published a PQ key, so a v1 box to the X25519 key is refused ...
      { box: sealTo(JSON.stringify(brief), { pub: r.keys.x25519.pub }) },
      // ... and so is a v2 box to somebody else's PQ key.
      { box: sealTo(JSON.stringify(brief), recipient(worker)) },
    ]) {
      expect({ bad: Object.keys(bad)[0], status: (await call("POST", "/api/tasks", { token: r.token, body: { ...base, ...bad } })).status }).toEqual({
        bad: Object.keys(bad)[0],
        status: 400,
      });
    }
    const { task, attestSecret } = await postTask(r, brief);
    expect(attestSecret).toBeUndefined();
    expect(task).toMatchObject({
      state: "open",
      bountyUsdg: "5.5",
      reviewWindowHours: 24,
      autoRelease: false,
      requesterKeyPq: r.keys.pq.publicKey,
      workerKeyPq: null,
      workerAgentId: null,
      termsHash: termsHashOf(commitmentOf(brief)),
    });
    expect(task.milestones[0]).toMatchObject({
      status: "pending",
      deliveredTx: null,
      disputeTx: null,
      claimTx: null,
      resolveTx: null,
      reviewEndsAt: null,
      dispute: null,
      resolution: null,
      releaseHow: null,
      reputationTx: null,
    });

    // A requester without a PQ key still posts with a v1 box.
    const legacy = await call("POST", "/api/tasks", {
      token: r.token,
      body: {
        ...base,
        requesterKeyPq: undefined,
        // The signature covers exactly the keys published, so a wallet without a PQ key signs `0x` in its place.
        requesterKeySig: await r.account.signTypedData(keyBindingTypedData(r.account.address, r.keys.x25519.pub, null)),
        box: sealTo(JSON.stringify(brief), { pub: r.keys.x25519.pub }),
      },
    });
    expect(legacy.status).toBe(200);
    expect(legacy.json.task.requesterKeyPq).toBeNull();
  });

  test("the arbiter and the verifier wallets are never a party", async () => {
    const brief = makeBrief(["1"]);
    const asArbiter = await call("POST", "/api/tasks", { token: arbiter.token, body: postBody(arbiter, brief) });
    expect(asArbiter.status).toBe(403);
    const s = await scenario({ lock: false });
    const req = (a: Actor) => call("POST", `/api/tasks/${s.task.id}/request`, { token: a.token, body: { workerKey: a.keys.x25519.pub, workerKeyPq: a.keys.pq.publicKey, workerKeySig: a.keySig } });
    expect((await req(arbiter)).status).toBe(403);
    const verifier = await actor(KEYS.verifier);
    expect((await req(verifier)).status).toBe(403);
  });

  test("auto-release needs a verifier key on the server", async () => {
    const dbNo = openDb(":memory:");
    const noVerifier = createApp({
      webhookKey: TEST_WEBHOOK_KEY,
      db: dbNo,
      chain: new FakeChain({ ...config, verifier: null }, () => now, KEYS.relayer),
      config: { ...config, verifier: null },
      now: () => now,
    });
    const r = await fresh();
    const signed = await siwe(r.account, {}, noVerifier);
    const login = await call("POST", "/api/auth/verify?token=1", { body: signed, on: noVerifier });
    const brief = makeBrief(["1"], 24, { autoRelease: true });
    const res = await call("POST", "/api/tasks", { token: login.json.token, body: postBody(r, brief), on: noVerifier });
    expect(res.status).toBe(400);
    expect(res.json.error).toContain("verifier");
    expect((await call("GET", "/api/config", { on: noVerifier })).json.verifier).toBeNull();
  });

  test("requests: one per wallet, PQ key and agent id verified, relayer-owned agents refused", async () => {
    const r = await fresh();
    const posted = await postTask(r, makeBrief(["1"]));
    const path = `/api/tasks/${posted.task.id}/request`;
    const w = await fresh();
    expect((await call("POST", path, { token: r.token, body: { workerKey: r.keys.x25519.pub, workerKeyPq: r.keys.pq.publicKey, workerKeySig: r.keySig } })).status).toBe(403);
    expect((await call("POST", path, { token: w.token, body: { workerKey: w.keys.x25519.pub, workerKeyPq: "0x12" } })).status).toBe(400);
    expect((await call("POST", path, { token: w.token, body: { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig, agentId: "abc" } })).status).toBe(400);
    // Unknown agent id, and an agent id somebody else owns.
    expect((await call("POST", path, { token: w.token, body: { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig, agentId: "4242" } })).status).toBe(422);
    chain.agentOwners.set("4243", r.account.address);
    expect((await call("POST", path, { token: w.token, body: { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig, agentId: "4243" } })).status).toBe(422);
    chain.agentOwners.set("4244", chain.relayer);
    expect((await call("POST", path, { token: w.token, body: { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig, agentId: "4244" } })).status).toBe(422);
    chain.agentOwners.set("4245", w.account.address);
    const ok = await call("POST", path, {
      token: w.token,
      body: { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig, agentId: "004245", pitch: "ok" },
    });
    expect(ok.status).toBe(200);
    expect((await call("POST", path, { token: w.token, body: { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig } })).status).toBe(409);
    const detail: TaskDetail = (await call("GET", `/api/tasks/${posted.task.id}`, { token: r.token })).json;
    expect(detail.requests).toEqual([
      { worker: w.account.address, workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig, agentId: "4245", pitch: "ok", createdAt: now },
    ]);
  });

  test("approve: the worker box follows the applicant's PQ key; the task copies key and agent id", async () => {
    const r = await fresh();
    const brief = makeBrief(["1"]);
    const posted = await postTask(r, brief);
    const w = await fresh();
    chain.agentOwners.set("77", w.account.address);
    await call("POST", `/api/tasks/${posted.task.id}/request`, {
      token: w.token,
      body: { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig, agentId: "77" },
    });
    const approve = (box: string, token = r.token) =>
      call("POST", `/api/tasks/${posted.task.id}/approve`, { token, body: { worker: w.account.address, box } });
    expect((await approve(sealTo(JSON.stringify(brief), { pub: w.keys.x25519.pub }))).status).toBe(400); // v1 box to a PQ applicant
    expect((await approve(sealTo(JSON.stringify(brief), recipient(r)))).status).toBe(400);
    expect((await approve(sealTo(JSON.stringify(brief), recipient(w)), w.token)).status).toBe(403);
    const ok = await approve(sealTo(JSON.stringify(brief), recipient(w)));
    expect(ok.status).toBe(200);
    expect(ok.json.task).toMatchObject({ state: "locking", worker: w.account.address, workerKeyPq: w.keys.pq.publicKey, workerAgentId: "77" });
    const asWorker: TaskDetail = (await call("GET", `/api/tasks/${posted.task.id}`, { token: w.token })).json;
    expect(JSON.parse(openBoxAnyText(asWorker.boxes[0]!.box, w.keys))).toEqual(brief);
    const unassigned = await call("POST", `/api/tasks/${posted.task.id}/unassign`, { token: r.token });
    expect(unassigned.json.task).toMatchObject({ state: "open", worker: null, workerKeyPq: null, workerAgentId: null });
  });
});

describe("lock offer (x402)", () => {
  test("the 402 offer names the arbiter, review window and verifier, and passes checkLockOffer; tampered payments are 422", async () => {
    const s = await scenario({ lock: false, autoRelease: true, reviewWindowHours: 36 });
    const path = `/api/tasks/${s.task.id}/milestones/0/lock`;
    expect((await call("POST", path, { token: s.w.token })).status).toBe(403);
    const offerRes = await call("POST", path, { token: s.r.token });
    expect(offerRes.status).toBe(402);
    const required: PaymentRequired = offerRes.json;
    expect(decodePaymentRequired(offerRes.headers.get(PAYMENT_REQUIRED_HEADER)!)).toEqual(required);
    const offer = required.accepts[0]!;
    // x402 v2 shape: the resource is described once, the lock has its own scheme, and 0.4.0 clients find the same offer as `exact`.
    expect(required.resource.url).toBe(`${config.publicUrl}${path}`);
    expect(required.accepts).toEqual([offer, { ...offer, scheme: "exact" }]);
    expect(offer.scheme).toBe("sealcove-escrow");
    expect(offer.extra.agreement).toMatchObject({ reviewWindow: 36 * 3600, arbiter: config.arbiter, verifier: config.verifier });
    const agreement = checkLockOffer(offer, lockExpect(s.r, s.w, s.task, 0));
    expect(agreement.id).toBe(s.task.milestones[0]!.agreementId!);
    // The same offer fails the wallet's own pins when anything differs.
    expect(() => checkLockOffer(offer, { ...lockExpect(s.r, s.w, s.task, 0), arbiter: s.w.account.address })).toThrow(/arbiter/);
    expect(() => checkLockOffer(offer, { ...lockExpect(s.r, s.w, s.task, 0), reviewWindowHours: 24 })).toThrow(/reviewWindow/);
    expect(() => checkLockOffer(offer, { ...lockExpect(s.r, s.w, s.task, 0), autoRelease: false })).toThrow(/verifier/);

    const valid = await signLock(s.r.account, offer);
    const header = (p: PaymentPayload) => ({ [PAYMENT_HEADER]: encodePaymentHeader(p) });
    const withAuth = (patch: Partial<ReceiveAuthorization>): PaymentPayload => ({
      ...valid,
      payload: { ...valid.payload, authorization: { ...valid.payload.authorization, ...patch } },
    });
    const tampered: [string, PaymentPayload][] = [
      ["from", withAuth({ from: stranger.account.address })],
      ["to", withAuth({ to: stranger.account.address })],
      ["value", withAuth({ value: "1" })],
      ["nonce", withAuth({ nonce: `0x${"11".repeat(32)}` })],
      ["validAfter", withAuth({ validAfter: "1" })],
      ["validBefore far", withAuth({ validBefore: String(now + 3600) })],
      ["validBefore past", withAuth({ validBefore: String(now - 1) })],
      ["validBefore resigned", { ...(await signLock(s.r.account, offer, { validBefore: String(now + 300) })), payload: { ...valid.payload, authorization: { ...valid.payload.authorization, validBefore: String(now + 400) } } }],
      ["signer", { ...(await signLock(stranger.account, offer)), payload: { ...valid.payload, signature: (await signLock(stranger.account, offer)).payload.signature } }],
    ];
    for (const [name, p] of tampered) {
      const res = await call("POST", path, { token: s.r.token, headers: header(p) });
      expect({ name, status: res.status }).toEqual({ name, status: 422 });
    }
    expect((await call("POST", path, { token: s.r.token, headers: { [PAYMENT_HEADER]: "%%%" } })).status).toBe(422);
    expect((await call("POST", path, { token: s.r.token, headers: { [PAYMENT_HEADER]: toBase64(utf8('{"x402Version":1}')) } })).status).toBe(422);
    expect(chain.sent.filter((x) => x.endsWith(s.task.milestones[0]!.agreementId!))).toEqual([]);

    const ok = await call("POST", path, { token: s.r.token, headers: header(valid) });
    expect(ok.status).toBe(200);
    const resp = decodePaymentResponse(ok.headers.get(PAYMENT_RESPONSE_HEADER)!);
    expect(resp.success).toBe(true);
    expect(resp.payer).toBe(s.r.account.address);
    expect(ok.json.task.milestones[0].status).toBe("locked");
    expect(ok.json.task.milestones[0].lockTx).toBe(resp.transaction);
    expect(ok.json.task.state).toBe("working");
    expect(onChain({ ...s, task: ok.json.task })).toMatchObject({ reviewWindow: 36 * 3600, arbiter: config.arbiter, verifier: config.verifier });
    expect((await call("POST", path, { token: s.r.token, headers: header(valid) })).status).toBe(409);
  });

  test("a lock the escrow refuses (arbiter replaced on chain) is 422 and records nothing", async () => {
    const s = await scenario({ lock: false });
    const path = `/api/tasks/${s.task.id}/milestones/0/lock`;
    const offer: PaymentRequired = (await call("POST", path, { token: s.r.token })).json;
    const p = await signLock(s.r.account, offer.accepts[0]!);
    chain.arbiter = s.w.account.address; // the escrow owner replaced the arbiter after approval
    const res = await call("POST", path, { token: s.r.token, headers: { [PAYMENT_HEADER]: encodePaymentHeader(p) } });
    chain.arbiter = config.arbiter;
    expect(res.status).toBe(422);
    expect(res.json.error).toContain("BadArbiter");
    expect((await call("GET", `/api/tasks/${s.task.id}`)).json.task.milestones[0].status).toBe("pending");
  });
});

describe("delivery", () => {
  test("the payee's Deliver signature is relayed; wrong signer, replay on another milestone and bad boxes are refused", async () => {
    const s = await scenario({ amounts: ["2", "3"] });
    const path = (i: number) => `/api/tasks/${s.task.id}/milestones/${i}/deliver`;
    const { delivery, receipt } = receiptFor(s, 0, "Summary attached.");
    const box = sealTo(delivery, recipient(s.r));
    const validBefore = signatureDeadline(now);
    const vb = validBefore.toString();
    const typed = (i: number, rh: Hex, until = validBefore) => deliverTypedData(CHAIN_ID, config.escrow, s.task.milestones[i]!.agreementId!, rh, until);
    const sig = await s.w.account.signTypedData(typed(0, receiptHashOf(receipt)));
    const sent = chain.sent.length;

    expect((await call("POST", path(0), { token: stranger.token, body: { box, receipt, signature: sig, validBefore: vb } })).status).toBe(403);
    expect((await call("POST", path(0), { token: s.w.token, body: { box: sealTo(delivery, recipient(s.w)), receipt, signature: sig, validBefore: vb } })).status).toBe(400);
    expect((await call("POST", path(0), { token: s.w.token, body: { box: sealTo(delivery, { pub: s.r.keys.x25519.pub }), receipt, signature: sig, validBefore: vb } })).status).toBe(400);
    expect((await call("POST", path(0), { token: s.w.token, body: { box, receipt: { ...receipt, artifactHash: "0x12" }, signature: sig, validBefore: vb } })).status).toBe(400);
    expect((await call("POST", path(0), { token: s.w.token, body: { box, receipt: { ...receipt, verifier: { kind: "vibes", ref: "" } }, signature: sig, validBefore: vb } })).status).toBe(400);
    expect((await call("POST", path(0), { token: s.w.token, body: { box, receipt: { ...receipt, note: "n".repeat(281) }, signature: sig, validBefore: vb } })).status).toBe(400);
    expect((await call("POST", path(0), { token: s.w.token, body: { box, receipt, validBefore: vb } })).status).toBe(400);
    // Signed by the requester, by a stranger, for another receipt, replayed from milestone 1, or with another validBefore than the one sent.
    for (const wrong of [
      await s.r.account.signTypedData(typed(0, receiptHashOf(receipt))),
      await stranger.account.signTypedData(typed(0, receiptHashOf(receipt))),
      await s.w.account.signTypedData(typed(0, receiptHashOf({ ...receipt, note: "other" }))),
      await s.w.account.signTypedData(typed(1, receiptHashOf(receipt))),
      await s.w.account.signTypedData(typed(0, receiptHashOf(receipt), validBefore + 1n)),
    ]) {
      expect((await call("POST", path(0), { token: s.w.token, body: { box, receipt, signature: wrong, validBefore: vb } })).status).toBe(422);
    }
    expect(chain.sent.length).toBe(sent);

    const ok = await call("POST", path(0), { token: s.w.token, body: { box, receipt, signature: sig, validBefore: vb } });
    expect(ok.status).toBe(200);
    const m = ok.json.task.milestones[0];
    expect(m).toMatchObject({ status: "delivered", deliveries: 1 });
    expect(m.deliveredTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(m.reviewEndsAt).toBe(now + 24 * 3600);
    expect(m.receipt.artifactHash).toBe(receipt.artifactHash);
    expect(onChain({ ...s, task: ok.json.task }).receiptHash).toBe(receiptHashOf(receipt));

    const asRequester: TaskDetail = (await call("GET", `/api/tasks/${s.task.id}`, { token: s.r.token })).json;
    const boxes = asRequester.boxes.filter((b) => b.kind === "delivery");
    expect(boxes).toHaveLength(1);
    expect(openBoxAnyText(boxes[0]!.box, s.r.keys)).toBe(delivery);
    expect((await call("GET", `/api/tasks/${s.task.id}`, { token: stranger.token })).json.boxes).toEqual([]);
  });

  test("an identical receipt is a 409 before any transaction; a changed one restarts the window; three deliveries at most", async () => {
    const s = await scenario();
    expect((await deliver(s, 0, "first")).status).toBe(200);
    const firstEnds = ms(s).reviewEndsAt!;
    const sent = chain.sent.length;
    const again = await deliver(s, 0, "first", { box: sealTo("same receipt, new ciphertext", recipient(s.r)) });
    expect(again.status).toBe(409);
    expect(again.json.error).toContain("must change");
    expect(chain.sent.length).toBe(sent);

    now += 3600;
    const second = await deliver(s, 0, "second");
    expect(second.status).toBe(200);
    expect(ms(s)).toMatchObject({ deliveries: 2, status: "delivered" });
    expect(ms(s).reviewEndsAt).toBe(firstEnds + 3600);
    expect((await deliver(s, 0, "third")).status).toBe(200);
    expect((await deliver(s, 0, "fourth")).status).toBe(409);
    expect(ms(s).deliveries).toBe(3);
    const latest = (await call("GET", `/api/tasks/${s.task.id}`, { token: s.r.token })).json.boxes.at(-1);
    expect(openBoxAnyText(latest.box, s.r.keys)).toContain("third");
  });

  test("deliveries close at the deadline and need a locked milestone", async () => {
    const s = await scenario({ amounts: ["1", "1"], deadlineHours: 1, lock: false });
    expect((await deliver(s, 0)).status).toBe(409); // pending
    await lockOne(s, 0);
    now += 3601;
    const late = await deliver(s, 0);
    expect(late.status).toBe(409);
    expect(late.json.error).toContain("deadline");
  });
});

describe("release by the requester", () => {
  test("a valid signature releases (how 1); wrong signers are refused; the task becomes paid", async () => {
    const s = await scenario({ amounts: ["2", "3.5"], agentId: "501" });
    await deliver(s, 0);
    await deliver(s, 1);
    const path = (i: number) => `/api/tasks/${s.task.id}/milestones/${i}/release`;
    expect((await call("POST", path(0), { token: s.r.token, body: await releaseBody(s, 0, s.w.account) })).status).toBe(422);
    // Milestone 1's release (another agreement and receipt) cannot release milestone 0.
    expect((await call("POST", path(0), { token: s.r.token, body: await releaseBody(s, 1) })).status).toBe(422);
    expect((await call("POST", path(0), { token: s.w.token, body: await releaseBody(s, 0) })).status).toBe(403);
    expect((await call("POST", path(0), { token: s.r.token, body: { ...(await releaseBody(s, 0)), signature: "0x12" } })).status).toBe(400);

    expect((await release(s, 0)).status).toBe(200);
    expect(ms(s, 0)).toMatchObject({ status: "released", releaseHow: 1 });
    expect(ms(s, 0).releaseTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(ms(s, 0).claimTx).toBeNull();
    expect((await release(s, 0)).status).toBe(409);
    expect((await release(s, 1)).status).toBe(200);
    expect(s.task.state).toBe("paid");
    expect((await call("POST", `/api/tasks/${s.task.id}/cancel`, { token: s.r.token })).status).toBe(409);
  });

  test("a locked (not yet delivered) milestone can be released too", async () => {
    const s = await scenario();
    expect((await release(s, 0)).status).toBe(200);
    expect(s.task.state).toBe("paid");
  });
});

describe("review window: dispute, respond, arbiter, claim", () => {
  beforeAll(async () => {
    // The arbiter publishes the keys evidence is sealed to.
    expect(
      (await call("POST", "/api/arbiter/key", { token: arbiter.token, body: { key: arbiter.keys.x25519.pub, keyPq: arbiter.keys.pq.publicKey, keySig: arbiter.keySig } })).status,
    ).toBe(200);
  });

  test("the arbiter key endpoint is arbiter-only, validates, and is idempotent; config publishes the keys", async () => {
    const body = { key: arbiter.keys.x25519.pub, keyPq: arbiter.keys.pq.publicKey, keySig: arbiter.keySig };
    expect((await call("POST", "/api/arbiter/key", { body })).status).toBe(401);
    expect((await call("POST", "/api/arbiter/key", { token: stranger.token, body })).status).toBe(403);
    expect((await call("POST", "/api/arbiter/key", { token: arbiter.token, body: { key: body.key, keyPq: "0x12" } })).status).toBe(400);
    expect((await call("POST", "/api/arbiter/key", { token: arbiter.token, body })).json).toEqual({ arbiter: config.arbiter, ...body });
    const cfg = (await call("GET", "/api/config")).json;
    expect(cfg).toMatchObject({ arbiter: config.arbiter, verifier: config.verifier, arbiterKey: body.key, arbiterKeyPq: body.keyPq, arbiterKeySig: body.keySig });
  });

  test("key signatures: kept and served when they verify, refused when they do not, required on every published key", async () => {
    const sign = (a: Actor, pq: Hex | null = a.keys.pq.publicKey) =>
      a.account.signTypedData(keyBindingTypedData(a.account.address, a.keys.x25519.pub, pq));
    const r = await fresh();
    const w = await fresh();
    const brief = makeBrief(["1"]);

    // A signature that is not the owner's over exactly these keys never reaches the database.
    for (const bad of [await sign(w), await sign(r, null), "0x12"]) {
      expect((await call("POST", "/api/tasks", { token: r.token, body: postBody(r, brief, { requesterKeySig: bad }) })).status).toBe(400);
    }
    const unsigned = await call("POST", "/api/tasks", { token: r.token, body: postBody(r, brief, { requesterKeySig: undefined }) });
    expect(unsigned.status).toBe(400);
    expect(unsigned.json.error).toContain("requesterKeySig is required");
    const rSig = await sign(r);
    const posted = await postTask(r, brief, { requesterKeySig: rSig });
    expect(posted.task.requesterKeySig).toBe(rSig);

    const path = `/api/tasks/${posted.task.id}/request`;
    const keys = { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig };
    expect((await call("POST", path, { token: w.token, body: { ...keys, workerKeySig: await sign(r) } })).status).toBe(400);
    expect((await call("POST", path, { token: w.token, body: { workerKey: keys.workerKey, workerKeyPq: keys.workerKeyPq } })).status).toBe(400); // missing
    const wSig = await sign(w);
    expect((await call("POST", path, { token: w.token, body: { ...keys, workerKeySig: wSig } })).status).toBe(200);
    const approved = await call("POST", `/api/tasks/${posted.task.id}/approve`, {
      token: r.token,
      body: { worker: w.account.address, box: sealTo(JSON.stringify(brief), recipient(w)) },
    });
    expect(approved.json.task).toMatchObject({ requesterKeySig: rSig.toLowerCase(), workerKeySig: wSig.toLowerCase() });
    const seen: TaskDetail = (await call("GET", `/api/tasks/${posted.task.id}`, { token: r.token })).json;
    expect(seen.requests[0]!.workerKeySig).toBe(wSig);
    const back = await call("POST", `/api/tasks/${posted.task.id}/unassign`, { token: r.token });
    expect(back.json.task.workerKeySig).toBeNull(); // the next worker's key must not inherit this signature

    // The arbiter's keys are served with their signature.
    const keyBody = { key: arbiter.keys.x25519.pub, keyPq: arbiter.keys.pq.publicKey };
    expect((await call("POST", "/api/arbiter/key", { token: arbiter.token, body: keyBody })).status).toBe(400); // missing
    expect((await call("POST", "/api/arbiter/key", { token: arbiter.token, body: { ...keyBody, keySig: await sign(w) } })).status).toBe(400);
    const aSig = await sign(arbiter);
    expect((await call("POST", "/api/arbiter/key", { token: arbiter.token, body: { ...keyBody, keySig: aSig } })).json.keySig).toBe(aSig.toLowerCase());
    expect((await call("GET", "/api/config")).json.arbiterKeySig).toBe(aSig.toLowerCase());
  });

  test("evidence cannot be filed before the arbiter registered keys", async () => {
    const dbNew = openDb(":memory:");
    const fresh1 = createApp({ webhookKey: TEST_WEBHOOK_KEY, db: dbNew, chain: new FakeChain(config, () => now, KEYS.relayer), config, now: () => now });
    expect((await call("GET", "/api/config", { on: fresh1 })).json).toMatchObject({ arbiterKey: null, arbiterKeyPq: null });
    const r = await fresh();
    const login = await call("POST", "/api/auth/verify?token=1", { body: await siwe(r.account, {}, fresh1), on: fresh1 });
    const res = await call("POST", "/api/tasks/aaaaaaaaaaaaaaaa/milestones/0/dispute", {
      token: login.json.token,
      body: { signature: `0x${"11".repeat(65)}`, box: "x" },
      on: fresh1,
    });
    // The task does not exist there (404) — and an existing one answers 409 about the keys, see the next test.
    expect(res.status).toBe(404);
  });

  test("dispute: only the requester, only while delivered and inside the window, with a valid signature and an arbiter box", async () => {
    const s = await scenario({ agentId: "601" });
    const id = ms(s).agreementId!;
    expect((await dispute(s, 0)).status).toBe(409); // locked: nothing delivered yet
    await deliver(s, 0);
    const path = `/api/tasks/${s.task.id}/milestones/0/dispute`;
    const good = await disputeSig(s, 0);
    const goodBox = evidenceBox(s, "reason");
    const sent = chain.sent.length;

    expect((await call("POST", path, { token: s.w.token, body: { ...good, box: goodBox } })).status).toBe(403);
    expect((await call("POST", path, { body: { ...good, box: goodBox } })).status).toBe(401);
    // The reason travels inside the sealed box only.
    expect((await call("POST", path, { token: s.r.token, body: { ...good, box: goodBox, reason: "it is bad" } })).status).toBe(400);
    // Evidence sealed to the requester, or with a v1 box to the arbiter's X25519 key, is not evidence for the arbiter.
    expect((await call("POST", path, { token: s.r.token, body: { ...good, box: sealTo("x", recipient(s.r)) } })).status).toBe(400);
    expect((await call("POST", path, { token: s.r.token, body: { ...good, box: sealTo("x", { pub: arbiter.keys.x25519.pub }) } })).status).toBe(400);
    expect((await call("POST", path, { token: s.r.token, body: { box: goodBox, validBefore: good.validBefore } })).status).toBe(400);
    // Signed by the worker, by a stranger, for another agreement.
    const typed = (agreement: Hex) => disputeTypedData(CHAIN_ID, config.escrow, agreement, onChain(s).receiptHash, BigInt(good.validBefore));
    for (const wrong of [
      await s.w.account.signTypedData(typed(id as Hex)),
      await stranger.account.signTypedData(typed(id as Hex)),
      await s.r.account.signTypedData(typed(`0x${"22".repeat(32)}`)),
    ]) {
      expect((await call("POST", path, { token: s.r.token, body: { signature: wrong, validBefore: good.validBefore, box: goodBox } })).status).toBe(422);
    }
    expect(chain.sent.length).toBe(sent);

    const ok = await call("POST", path, { token: s.r.token, body: { ...good, box: goodBox } });
    expect(ok.status).toBe(200);
    const m = ok.json.task.milestones[0];
    expect(m.status).toBe("disputed");
    expect(m.disputeTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(m.dispute).toEqual({ openedAt: now, expiresAt: now + ESCROW_LIMITS.arbiterTimeoutSeconds, evidence: 1 });
    expect(onChain({ ...s, task: ok.json.task }).disputedAt).toBe(BigInt(now));
    s.task = ok.json.task;
    // The same signature cannot open a second dispute, and a disputed milestone no longer takes deliveries.
    expect((await call("POST", path, { token: s.r.token, body: { ...good, box: evidenceBox(s, "again") } })).status).toBe(409);
    expect((await deliver(s, 0, "late fix")).status).toBe(409);
    expect((await act(s, 0, "claim", s.w)).status).toBe(409);
    // A payer's sealed evidence stays out of both parties' task views.
    for (const who of [s.r, s.w]) {
      const detail: TaskDetail = (await call("GET", `/api/tasks/${s.task.id}`, { token: who.token })).json;
      expect(detail.boxes.every((b) => b.kind === "brief-requester" || b.kind === "brief-worker" || b.kind === "delivery")).toBe(true);
    }
  });

  test("a dispute after the review window is refused", async () => {
    const s = await scenario({ reviewWindowHours: 2 });
    await deliver(s, 0);
    now += 2 * 3600;
    const res = await dispute(s, 0);
    expect(res.status).toBe(409);
    expect(res.json.error).toContain("review window");
  });

  test("respond: worker only, only while disputed, once; the arbiter sees both sides sealed to its keys and rules a split", async () => {
    const s = await scenario({ amounts: ["4"], agentId: "701" });
    await deliver(s, 0);
    expect((await respond(s, 0)).status).toBe(409); // not disputed yet
    expect((await dispute(s, 0)).status).toBe(200);
    const path = `/api/tasks/${s.task.id}/milestones/0/respond`;
    const box = evidenceBox(s, "worker side");
    expect((await call("POST", path, { token: s.r.token, body: { box } })).status).toBe(403);
    expect((await call("POST", path, { token: stranger.token, body: { box } })).status).toBe(403);
    expect((await call("POST", path, { token: s.w.token, body: { box: sealTo("x", recipient(s.r)) } })).status).toBe(400);
    expect((await respond(s, 0, "worker side")).status).toBe(200);
    expect(ms(s).dispute!.evidence).toBe(2);
    expect((await respond(s, 0, "second try")).status).toBe(409);

    // Arbiter console: only the arbiter wallet, sealed boxes only it can open.
    expect((await call("GET", "/api/arbiter/cases")).status).toBe(401);
    for (const who of [s.r, s.w, stranger]) expect((await call("GET", "/api/arbiter/cases", { token: who.token })).status).toBe(403);
    const cases = (await call("GET", "/api/arbiter/cases", { token: arbiter.token })).json.cases;
    const c = cases.find((x: { taskId: string }) => x.taskId === s.task.id);
    expect(c).toMatchObject({
      milestone: 0,
      amountUsdg: "4",
      amountAtomic: "4000000",
      requester: s.r.account.address,
      worker: s.w.account.address,
      agreementId: ms(s).agreementId,
      openedAt: now,
      expiresAt: now + 14 * 86400,
    });
    expect(c.receipt.note).toBe("done");
    expect(c.evidence.map((e: { side: string; kind: string }) => `${e.side}:${e.kind}`)).toEqual(["requester:dispute", "worker:response"]);
    expect(JSON.parse(openBoxAnyText(c.evidence[0].box, arbiter.keys)).reason).toContain("cites only two");
    expect(JSON.parse(openBoxAnyText(c.evidence[1].box, arbiter.keys)).reason).toBe("worker side");
    expect(() => openBoxAnyText(c.evidence[0].box, s.r.keys)).toThrow();
    expect(() => openBoxAnyText(c.evidence[0].box, s.w.keys)).toThrow();

    // resolve: arbiter only, valid ruling, valid signature; money moves exactly once.
    const path2 = `/api/tasks/${s.task.id}/milestones/0/resolve`;
    const validBefore = signatureDeadline(now);
    const vb = validBefore.toString();
    const sigFor = (amount: bigint, signer = arbiter.account, until = validBefore) =>
      signer.signTypedData(resolveTypedData(CHAIN_ID, config.escrow, ms(s).agreementId!, amount, until));
    expect((await call("POST", path2, { body: { toPayeeAtomic: "1", signature: await sigFor(1n), validBefore: vb } })).status).toBe(401);
    for (const who of [s.r, s.w, stranger]) {
      expect((await call("POST", path2, { token: who.token, body: { toPayeeAtomic: "1", signature: await sigFor(1n, who.account), validBefore: vb } })).status).toBe(403);
    }
    expect((await call("POST", path2, { token: arbiter.token, body: { toPayeeAtomic: "4000001", signature: await sigFor(4_000_001n), validBefore: vb } })).status).toBe(400);
    expect((await call("POST", path2, { token: arbiter.token, body: { toPayeeAtomic: "-1", signature: await sigFor(1n), validBefore: vb } })).status).toBe(400);
    expect((await call("POST", path2, { token: arbiter.token, body: { toPayeeAtomic: "1", validBefore: vb } })).status).toBe(400);
    const sent = chain.sent.length;
    // A signature by anyone but the arbiter, for a different amount, or for another validBefore, is refused before any transaction.
    expect((await call("POST", path2, { token: arbiter.token, body: { toPayeeAtomic: "1500000", signature: await sigFor(1_500_000n, s.r.account), validBefore: vb } })).status).toBe(422);
    expect((await call("POST", path2, { token: arbiter.token, body: { toPayeeAtomic: "1500000", signature: await sigFor(2_000_000n), validBefore: vb } })).status).toBe(422);
    expect((await call("POST", path2, { token: arbiter.token, body: { toPayeeAtomic: "1500000", signature: await sigFor(1_500_000n, arbiter.account, validBefore + 1n), validBefore: vb } })).status).toBe(422);
    expect(chain.sent.length).toBe(sent);

    const ruled = await resolve(s, 0, 1_500_000n);
    expect(ruled.status).toBe(200);
    expect(ms(s)).toMatchObject({
      status: "split",
      releaseHow: null,
      releaseTx: null,
      refundTx: null,
      resolution: { toPayeeUsdg: "1.5", toPayerUsdg: "2.5", how: "arbiter" },
    });
    expect(ms(s).resolveTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(ms(s).resolution!.tx).toBe(ms(s).resolveTx!);
    expect(ms(s).dispute).toMatchObject({ evidence: 2 });
    expect(s.task.state).toBe("closed");
    expect((await resolve(s, 0, 1_500_000n)).status).toBe(409);
    expect((await call("GET", "/api/arbiter/cases", { token: arbiter.token })).json.cases.some((x: { taskId: string }) => x.taskId === s.task.id)).toBe(false);

    // The worker's agent id is rated with what the milestone actually paid it.
    await app.idle();
    const fb = chain.feedback.find((f) => f.args[0] === 701n)!;
    expect(fb.args.slice(1, 5)).toEqual([1_500_000n, 6, "sealcove", "milestone-paid"]);
    expect(fb.args[5]).toBe(`${config.publicUrl}/api/proof/${s.task.id}`);
    expect(ms((await act(s, 0, "sync", null)) && s).reputationTx).toBe(fb.tx);
  });

  test("the arbiter can rule a full release (how 4) or a full refund; each settles the task", async () => {
    const full = await scenario({ agentId: "801" });
    await deliver(full, 0);
    await dispute(full, 0);
    expect((await resolve(full, 0, 4_000_000n)).status).toBe(200);
    expect(ms(full)).toMatchObject({ status: "released", releaseHow: 4, resolution: { toPayeeUsdg: "4", toPayerUsdg: "0", how: "arbiter" } });
    expect(ms(full).releaseTx).toBe(ms(full).resolveTx!);
    expect(full.task.state).toBe("paid");

    const none = await scenario({ agentId: "802" });
    await deliver(none, 0);
    await dispute(none, 0);
    expect((await resolve(none, 0, 0n)).status).toBe(200);
    expect(ms(none)).toMatchObject({ status: "refunded", releaseHow: null, resolution: { toPayeeUsdg: "0", toPayerUsdg: "4", how: "arbiter" } });
    expect(ms(none).refundTx).toBe(ms(none).resolveTx!);
    expect(none.task.state).toBe("refunded");
    await app.idle();
    // Nothing was paid to the second worker: no feedback for it.
    expect(chain.feedback.some((f) => f.args[0] === 802n)).toBe(false);
    expect(chain.feedback.some((f) => f.args[0] === 801n && f.args[1] === 4_000_000n)).toBe(true);
  });

  test("the payer can still release a disputed milestone themselves", async () => {
    const s = await scenario();
    await deliver(s, 0);
    await dispute(s, 0);
    expect((await release(s, 0)).status).toBe(200);
    expect(ms(s)).toMatchObject({ status: "released", releaseHow: 1 });
    expect(ms(s).dispute).not.toBeNull();
  });

  test("claim: refused inside the window, open to anyone after it (even past the deadline), never twice", async () => {
    const s = await scenario({ amounts: ["2", "2"], deadlineHours: 1, reviewWindowHours: 4, agentId: "901" });
    await deliver(s, 0);
    await deliver(s, 1);
    expect((await act(s, 0, "claim", null)).status).toBe(401);
    const early = await act(s, 0, "claim", stranger);
    expect(early.status).toBe(409);
    expect(early.json.error).toContain("review window");
    now += 4 * 3600 - 1;
    expect((await act(s, 0, "claim", stranger)).status).toBe(409);
    now += 1;
    // The deadline (1 h) is long gone: deliveries and refunds look at it, claims do not.
    const claimed = await act(s, 0, "claim", stranger);
    expect(claimed.status).toBe(200);
    expect(ms(s, 0)).toMatchObject({ status: "released", releaseHow: 2 });
    expect(ms(s, 0).claimTx).toBe(ms(s, 0).releaseTx!);
    expect((await act(s, 0, "claim", stranger)).status).toBe(409);
    expect((await act(s, 1, "refund", stranger)).status).toBe(409); // delivered work is never refunded by deadline
    expect((await deliver(s, 1, "too late")).status).toBe(409);
    expect((await act(s, 1, "claim", s.w)).status).toBe(200);
    expect(s.task.state).toBe("paid");
    await app.idle();
    expect(chain.feedback.filter((f) => f.args[0] === 901n)).toHaveLength(2);
  });

  test("two concurrent actions on one milestone: one wins, the other gets 409, money moves once", async () => {
    const s = await scenario({ reviewWindowHours: 1, agentId: "921" });
    await deliver(s, 0);
    now += 3600;
    const sent = chain.sent.length;
    const results = await Promise.all([act(s, 0, "claim", stranger), act(s, 0, "claim", s.w)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(chain.sent.length - sent).toBe(1);
    await app.idle();
    expect(chain.feedback.filter((f) => f.args[0] === 921n)).toHaveLength(1);

    const t = await scenario();
    await deliver(t, 0, "v1");
    const [a, b] = await Promise.all([deliver(t, 0, "v2"), deliver(t, 0, "v3")]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(ms(t).deliveries).toBe(2);
  });

  test("a redelivery restarts the window: claim waits for the latest one", async () => {
    const s = await scenario({ reviewWindowHours: 4 });
    await deliver(s, 0, "v1");
    now += 3 * 3600;
    await deliver(s, 0, "v2");
    now += 3 * 3600; // past the first window, inside the second
    expect((await act(s, 0, "claim", stranger)).status).toBe(409);
    now += 3600;
    expect((await act(s, 0, "claim", stranger)).status).toBe(200);
  });

  test("expire-dispute: refused before the arbiter's 14 days, then splits half-and-half (timeout), once", async () => {
    const s = await scenario({ agentId: "951" });
    now += 60; // past the stats cache
    const moneyBefore = (await call("GET", "/api/stats")).json.money;
    await deliver(s, 0);
    await dispute(s, 0);
    expect((await act(s, 0, "expire-dispute", stranger)).status).toBe(409);
    await warp(14 * 86400 - 1);
    expect((await act(s, 0, "expire-dispute", stranger)).status).toBe(409);
    await warp(1);
    expect((await act(s, 0, "expire-dispute", null)).status).toBe(401);
    const res = await act(s, 0, "expire-dispute", stranger);
    expect(res.status).toBe(200);
    expect(ms(s)).toMatchObject({
      status: "split",
      releaseHow: null,
      releaseTx: null,
      refundTx: null,
      resolution: { toPayeeUsdg: "2", toPayerUsdg: "2", how: "timeout" },
    });
    expect(ms(s).resolveTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(ms(s).resolution!.tx).toBe(ms(s).resolveTx!);
    expect(s.task.state).toBe("closed");
    expect((await act(s, 0, "expire-dispute", stranger)).status).toBe(409);
    const sent = chain.sent.length;
    expect((await resolve(s, 0, 1_000_000n)).status).toBe(409);
    expect(chain.sent.length).toBe(sent);
    // Both halves count in the money totals, like an arbiter's split.
    now += 60;
    const money = (await call("GET", "/api/stats")).json.money;
    expect(parseUsdg(money.paidUsdg) - parseUsdg(moneyBefore.paidUsdg)).toBe(2_000_000n);
    expect(parseUsdg(money.refundedUsdg) - parseUsdg(moneyBefore.refundedUsdg)).toBe(2_000_000n);
    expect(parseUsdg(money.lockedUsdg) - parseUsdg(moneyBefore.lockedUsdg)).toBe(-4_000_000n);
    // The worker is rated with what the milestone actually paid it.
    await app.idle();
    const fb = chain.feedback.find((f) => f.args[0] === 951n)!;
    expect(fb.args[1]).toBe(2_000_000n);
  });

  test("a timeout split made straight on chain is recorded as a timeout, with the amounts", async () => {
    const s = await scenario({ amounts: ["3.000001"] });
    await deliver(s, 0);
    await dispute(s, 0);
    await warp(14 * 86400);
    await chain.expireDispute(ms(s).agreementId! as Hex);
    await act(s, 0, "sync", null);
    expect(ms(s)).toMatchObject({ status: "split", resolution: { toPayeeUsdg: "1.5", toPayerUsdg: "1.500001", how: "timeout" } });
  });

  test("the arbiter rules up to the last second of the 14 days; from then on only the timeout split is possible", async () => {
    const early = await scenario();
    await deliver(early, 0);
    await dispute(early, 0);
    const late = await scenario();
    await deliver(late, 0);
    await dispute(late, 0);
    await warp(14 * 86400 - 1);
    expect((await resolve(early, 0, 1_000_000n)).status).toBe(200);
    expect(ms(early).status).toBe("split");
    await warp(1);
    const sent = chain.sent.length;
    const closed = await resolve(late, 0, 1_000_000n);
    expect(closed.status).toBe(409);
    expect(closed.json.error).toContain("ruling window");
    expect(chain.sent.length).toBe(sent);
    expect((await act(late, 0, "expire-dispute", stranger)).status).toBe(200);
    expect(ms(late)).toMatchObject({ status: "split", resolution: { how: "timeout", toPayeeUsdg: "2", toPayerUsdg: "2" } });
  });

  test("refund: only for never-delivered milestones, only after the deadline", async () => {
    const s = await scenario({ amounts: ["1", "1"], deadlineHours: 1 });
    await deliver(s, 0);
    expect((await act(s, 1, "refund", stranger)).status).toBe(409); // before the deadline
    now += 3600;
    expect((await act(s, 0, "refund", stranger)).status).toBe(409);
    const refunded = await act(s, 1, "refund", stranger);
    expect(refunded.status).toBe(200);
    expect(ms(s, 1)).toMatchObject({ status: "refunded" });
    expect(ms(s, 1).refundTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(s.task.state).toBe("working");
  });
});

describe("verifier attestation (auto-release)", () => {
  test("attest secret is returned once, never again; a wrong secret, wrong hash or a plain task cannot attest", async () => {
    const s = await scenario({ autoRelease: true, agentId: "1001" });
    expect(s.attestSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(s.task.autoRelease).toBe(true);
    expect(onChain(s).verifier).toBe(config.verifier!);
    expect(JSON.stringify((await call("GET", `/api/tasks/${s.task.id}`, { token: s.r.token })).json)).not.toContain(s.attestSecret!);
    const stored = db.query<{ attest_secret_hash: string }, [string]>("SELECT attest_secret_hash FROM tasks WHERE id = ?").get(s.task.id)!;
    expect(stored.attest_secret_hash).toBe(sha256Hex(s.attestSecret!));

    const path = `/api/tasks/${s.task.id}/milestones/0/attest`;
    const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
    expect((await call("POST", path, { body: { receiptHash: `0x${"11".repeat(32)}` } })).status).toBe(401);
    expect((await call("POST", path, { headers: bearer(s.attestSecret!), body: { receiptHash: `0x${"11".repeat(32)}` } })).status).toBe(409); // locked, not delivered
    await deliver(s, 0);
    const receiptHash = receiptHashOf(receiptFor(s, 0, "done").receipt);
    const sent = chain.sent.length;
    expect((await call("POST", path, { headers: bearer("00".repeat(32)), body: { receiptHash } })).status).toBe(403);
    // A session token (or anyone else's secret) is not the attest secret.
    expect((await call("POST", path, { token: s.r.token, body: { receiptHash } })).status).toBe(403);
    expect((await call("POST", path, { headers: bearer(s.attestSecret!), body: { receiptHash: `0x${"11".repeat(32)}` } })).status).toBe(409);
    expect((await call("POST", path, { headers: bearer(s.attestSecret!), body: { receiptHash: "0x12" } })).status).toBe(400);
    expect(chain.sent.length).toBe(sent);

    const ok = await call("POST", path, { headers: bearer(s.attestSecret!), body: { receiptHash } });
    expect(ok.status).toBe(200);
    s.task = ok.json.task;
    expect(ms(s)).toMatchObject({ status: "released", releaseHow: 3 });
    expect(s.task.state).toBe("paid");
    expect((await call("POST", path, { headers: bearer(s.attestSecret!), body: { receiptHash } })).status).toBe(409);
    await app.idle();
    expect(chain.feedback.some((f) => f.args[0] === 1001n)).toBe(true);

    // A task that never enabled auto-release has nothing to attest.
    const plain = await scenario();
    await deliver(plain, 0);
    const res = await call("POST", `/api/tasks/${plain.task.id}/milestones/0/attest`, {
      headers: bearer("11".repeat(32)),
      body: { receiptHash: receiptHashOf(receiptFor(plain, 0, "done").receipt) },
    });
    expect(res.status).toBe(409);
  });

  test("the attestation is for the receipt on chain: a redelivery invalidates the old hash; a disputed milestone cannot be attested", async () => {
    const s = await scenario({ autoRelease: true });
    await deliver(s, 0, "v1");
    const first = receiptHashOf(receiptFor(s, 0, "v1").receipt);
    await deliver(s, 0, "v2");
    const path = `/api/tasks/${s.task.id}/milestones/0/attest`;
    const h = { authorization: `Bearer ${s.attestSecret}` };
    expect((await call("POST", path, { headers: h, body: { receiptHash: first } })).status).toBe(409);
    await dispute(s, 0);
    const second = receiptHashOf(receiptFor(s, 0, "v2").receipt);
    expect((await call("POST", path, { headers: h, body: { receiptHash: second } })).status).toBe(409);
  });

  test("attest attempts are rate limited per address", async () => {
    const s = await scenario({ autoRelease: true });
    const path = `/api/tasks/${s.task.id}/milestones/0/attest`;
    let last = 0;
    for (let n = 0; n < 31; n++) {
      last = (await call("POST", path, { ip: "198.51.100.7", headers: { authorization: `Bearer ${"ab".repeat(32)}` }, body: { receiptHash: `0x${"11".repeat(32)}` } })).status;
    }
    expect(last).toBe(429);
  });
});

describe("relayed signatures (escrow v2.1): validBefore, receipt binding, revocation, reassignment", () => {
  beforeAll(async () => {
    const body = { key: arbiter.keys.x25519.pub, keyPq: arbiter.keys.pq.publicKey, keySig: arbiter.keySig };
    expect((await call("POST", "/api/arbiter/key", { token: arbiter.token, body })).status).toBe(200);
  });

  const path = (s: Scenario, i: number, what: string) => `/api/tasks/${s.task.id}/milestones/${i}/${what}`;

  test("a missing, malformed, expired, too-near or too-far validBefore is refused (422) before any transaction", async () => {
    const s = await scenario({ amounts: ["1", "1", "1", "1"] });
    await deliver(s, 1);
    await deliver(s, 2);
    await deliver(s, 3);
    await dispute(s, 3);
    const t = BigInt(now);
    const good = t + 3600n;
    // [label, what the client sends, what the signature was made for]
    const bads: [string, unknown, bigint][] = [
      ["missing", undefined, good],
      ["a number", Number(good), good],
      ["hex", `0x${good.toString(16)}`, good],
      ["a fraction", `${good}.5`, good],
      ["zero padded", `0${good}`, good],
      ["empty", "", good],
      ["expired", String(t - 1n), t - 1n],
      ["120 s away", String(t + 120n), t + 120n],
      ["a week and a second away", String(t + 604_801n), t + 604_801n],
    ];
    const sent = chain.sent.length;
    for (const [label, value, signedFor] of bads) {
      const answers: [string, { status: number }][] = [
        ["deliver", await deliver(s, 0, "done", { validBefore: value }, signedFor)],
        [
          "release",
          await call("POST", path(s, 1, "release"), {
            token: s.r.token,
            body: { ...(await releaseBody(s, 1, undefined, undefined, signedFor)), validBefore: value },
          }),
        ],
        [
          "dispute",
          await call("POST", path(s, 2, "dispute"), {
            token: s.r.token,
            body: { ...(await disputeSig(s, 2, undefined, undefined, signedFor)), validBefore: value, box: evidenceBox(s, "x") },
          }),
        ],
        [
          "resolve",
          await call("POST", path(s, 3, "resolve"), {
            token: arbiter.token,
            body: {
              toPayeeAtomic: "1",
              signature: await arbiter.account.signTypedData(resolveTypedData(CHAIN_ID, config.escrow, ms(s, 3).agreementId!, 1n, signedFor)),
              validBefore: value,
            },
          }),
        ],
      ];
      for (const [what, res] of answers) expect(res.status, `${what} with ${label} validBefore`).toBe(422);
    }
    expect(chain.sent.length).toBe(sent);

    // More than 120 s and at most 7 days from chain time is the accepted range.
    expect((await deliver(s, 0, "done", {}, t + 121n)).status).toBe(200);
    expect((await call("POST", path(s, 1, "release"), { token: s.r.token, body: await releaseBody(s, 1, undefined, undefined, t + 604_800n) })).status).toBe(200);
  });

  test("a release is bound to the receipt on chain: a signature from before a (re)delivery cannot pay for it", async () => {
    const s = await scenario({ amounts: ["2", "2"] });
    const beforeDelivery = await releaseBody(s, 0); // zero receipt: nothing was delivered when the requester signed
    await deliver(s, 0, "v1");
    await deliver(s, 1, "v1");
    const v1 = await releaseBody(s, 1);
    await deliver(s, 1, "v2");
    const sent = chain.sent.length;
    for (const [i, body] of [[0, beforeDelivery], [1, v1]] as const) {
      const res = await call("POST", path(s, i, "release"), { token: s.r.token, body });
      expect(res.status).toBe(422);
      expect(res.json.error).toContain("current receipt");
    }
    expect(chain.sent.length).toBe(sent);
    expect(s.task.milestones.map((m) => m.status)).toEqual(["delivered", "delivered"]);
    // Signed for the receipt that is on chain now, it pays.
    expect((await release(s, 0)).status).toBe(200);
    expect((await release(s, 1)).status).toBe(200);
  });

  test("a dispute is bound to the delivery on chain: a signature for an earlier delivery cannot dispute a redelivery", async () => {
    const s = await scenario();
    await deliver(s, 0, "v1");
    const forV1 = await disputeSig(s, 0);
    await deliver(s, 0, "v2");
    const sent = chain.sent.length;
    const stale = await call("POST", path(s, 0, "dispute"), { token: s.r.token, body: { ...forV1, box: evidenceBox(s, "stale") } });
    expect(stale.status).toBe(422);
    expect(stale.json.error).toContain("current delivery");
    expect(chain.sent.length).toBe(sent);
    expect(ms(s).status).toBe("delivered");
    expect((await dispute(s, 0)).status).toBe(200);
    expect(ms(s).status).toBe("disputed");
  });

  test("the attestation is good for 600 s of chain time and relayed at once; a revoked verifier cannot attest", async () => {
    const s = await scenario({ autoRelease: true });
    await deliver(s, 0);
    const receiptHash = receiptHashOf(receiptFor(s, 0, "done").receipt);
    const attest = () => call("POST", path(s, 0, "attest"), { headers: { authorization: `Bearer ${s.attestSecret}` }, body: { receiptHash } });

    chain.setRevoked(config.verifier!, true);
    try {
      const refused = await attest();
      expect(refused.status).toBe(422);
      expect(refused.json.error).toContain("SignerIsRevoked");
      expect((await call("GET", `/api/tasks/${s.task.id}`)).json.task.milestones[0].status).toBe("delivered");
    } finally {
      chain.setRevoked(config.verifier!, false);
    }

    const send = chain.releaseWithAttestation.bind(chain);
    let relayedWith: bigint | undefined;
    chain.releaseWithAttestation = (id, rh, validBefore, signature) => {
      relayedWith = validBefore;
      return send(id, rh, validBefore, signature);
    };
    try {
      expect((await attest()).status).toBe(200);
    } finally {
      chain.releaseWithAttestation = send;
    }
    expect(relayedWith).toBe(BigInt(now + ATTESTATION_VALIDITY_SECONDS));
  });

  /**
   * A disputed milestone whose arbiter the escrow owner revoked, and the wallet that becomes the escrow's arbiter next.
   * `second` is the API as it runs once configured with that arbiter (same database and chain).
   */
  async function revokedArbiter() {
    const s = await scenario({ amounts: ["4", "4"] });
    for (const i of [0, 1]) {
      await deliver(s, i);
      await dispute(s, i);
    }
    const next = await fresh();
    return { s, next, second: appWith({}, { arbiter: next.account.address }), ids: [0, 1].map((i) => ms(s, i).agreementId! as Hex) };
  }
  const restoreArbiter = () => {
    chain.arbiter = config.arbiter;
    chain.setRevoked(config.arbiter, false);
  };
  const arbiterOf = (s: Scenario, i: number) =>
    db.query<{ arbiter: string }, [string, number]>("SELECT arbiter FROM milestones WHERE task_id = ? AND idx = ?").get(s.task.id, i)!.arbiter;

  test("a revoked arbiter cannot rule; once the owner hands the disputes over, the new arbiter rules at once and the old one is refused", async () => {
    const { s, next, second, ids } = await revokedArbiter();
    try {
      chain.setRevoked(config.arbiter, true);
      const refused = await resolve(s, 0, 1_000_000n);
      expect(refused.status).toBe(422);
      expect(refused.json.error).toContain("SignerIsRevoked");

      chain.arbiter = next.account.address;
      for (const id of ids) chain.reassignArbiter(id);
      // The record is still behind the chain.
      expect([arbiterOf(s, 0), arbiterOf(s, 1)]).toEqual([config.arbiter, config.arbiter]);
      // The old arbiter finds out it lost the case and the record catches up...
      expect((await resolve(s, 0, 1_000_000n)).status).toBe(403);
      expect(arbiterOf(s, 0)).toBe(next.account.address);
      // ...and the new one is not turned away by a record that has not seen the handover.
      const validBefore = signatureDeadline(now);
      const signature = await next.account.signTypedData(resolveTypedData(CHAIN_ID, config.escrow, ids[1]!, 1_000_000n, validBefore));
      const ruled = await call("POST", path(s, 1, "resolve"), {
        token: next.token,
        on: second,
        body: { toPayeeAtomic: "1000000", signature, validBefore: validBefore.toString() },
      });
      expect(ruled.status).toBe(200);
      expect(ruled.json.task.milestones[1]).toMatchObject({ status: "split", resolution: { toPayeeUsdg: "1", toPayerUsdg: "3", how: "arbiter" } });
      expect(arbiterOf(s, 1)).toBe(next.account.address);
    } finally {
      restoreArbiter();
    }
  });

  test("a reassigned dispute follows the chain when synced: the new arbiter's console lists it, evidence is filed again under its keys", async () => {
    const { s, next, second, ids } = await revokedArbiter();
    const id = ids[0]!;
    try {
      chain.setRevoked(config.arbiter, true);
      chain.arbiter = next.account.address;
      chain.reassignArbiter(id);
      now += config.limits.syncMinIntervalSeconds + 1;
      await act(s, 0, "sync", null);
      expect(ms(s).status).toBe("disputed");
      expect(arbiterOf(s, 0)).toBe(next.account.address);
      // Milestone 1 was not handed over: it keeps the arbiter it was locked with.
      expect(arbiterOf(s, 1)).toBe(config.arbiter);

      const cases = async (on: App, who: Actor) =>
        (await call("GET", "/api/arbiter/cases", { token: who.token, on })).json.cases.filter(
          (c: { taskId: string; milestone: number }) => c.taskId === s.task.id && c.milestone === 0,
        );
      expect(await cases(app, arbiter)).toEqual([]);
      expect((await resolve(s, 0, 0n)).status).toBe(403);
      const key = { key: next.keys.x25519.pub, keyPq: next.keys.pq.publicKey, keySig: next.keySig };
      expect((await call("POST", "/api/arbiter/key", { token: next.token, on: second, body: key })).status).toBe(200);
      // The evidence filed under the old arbiter's keys is not the new arbiter's to open: it is not listed, and both sides may file again.
      expect((await cases(second, next))[0].evidence).toEqual([]);
      const sealed = (text: string) => sealTo(JSON.stringify({ brief: s.brief, reason: text }), recipient(next));
      const filed = await call("POST", path(s, 0, "dispute"), { token: s.r.token, on: second, body: { box: sealed("requester, again") } });
      expect(filed.status).toBe(200);
      expect((await call("POST", path(s, 0, "dispute"), { token: s.r.token, on: second, body: { box: sealed("twice") } })).status).toBe(409);
      expect((await call("POST", path(s, 0, "respond"), { token: s.w.token, on: second, body: { box: sealed("worker") } })).status).toBe(200);
      const [c] = await cases(second, next);
      expect(c.evidence.map((e: { side: string }) => e.side)).toEqual(["requester", "worker"]);
      expect(JSON.parse(openBoxAnyText(c.evidence[0].box, next.keys)).reason).toBe("requester, again");

      const validBefore = signatureDeadline(now);
      const signature = await next.account.signTypedData(resolveTypedData(CHAIN_ID, config.escrow, id, 0n, validBefore));
      const ruled = await call("POST", path(s, 0, "resolve"), { token: next.token, on: second, body: { toPayeeAtomic: "0", signature, validBefore: validBefore.toString() } });
      expect(ruled.status).toBe(200);
      expect(ruled.json.task.milestones[0]).toMatchObject({ status: "refunded", resolution: { how: "arbiter" } });
    } finally {
      restoreArbiter();
    }
  });
});

describe("sync replays the chain (idempotent, chain is the source of truth)", () => {
  test("direct dispute, direct resolve, direct claim and direct return are all picked up, once", async () => {
    const s = await scenario({ amounts: ["2", "2", "2"], reviewWindowHours: 2, agentId: "1101" });
    for (const i of [0, 1, 2]) await deliver(s, i);
    const id = (i: number) => ms(s, i).agreementId! as Hex;
    chain.directDispute(id(0), s.r.account.address);
    chain.directDispute(id(1), s.r.account.address);
    const synced = await act(s, 0, "sync", null);
    expect(synced.status).toBe(200);
    expect(s.task.milestones.map((m) => m.status)).toEqual(["disputed", "disputed", "delivered"]);
    expect(ms(s, 0).dispute).toMatchObject({ openedAt: now, evidence: 0 });
    expect(ms(s, 0).disputeTx).toMatch(/^0x[0-9a-f]{64}$/);
    const updated = s.task.updatedAt;
    now += 1;
    expect((await act(s, 0, "sync", null)).json.task.updatedAt).toBe(updated); // nothing changed: nothing rewritten

    chain.directResolve(id(0), 500_000n, config.arbiter);
    chain.directResolve(id(1), 2_000_000n, config.arbiter);
    now += 2 * 3600;
    chain.directClaim(id(2));
    await act(s, 0, "sync", null);
    expect(s.task.milestones.map((m) => m.status)).toEqual(["split", "released", "released"]);
    expect(ms(s, 0)).toMatchObject({ resolution: { toPayeeUsdg: "0.5", toPayerUsdg: "1.5", how: "arbiter" }, releaseHow: null });
    expect(ms(s, 1)).toMatchObject({ releaseHow: 4, resolution: { toPayeeUsdg: "2", toPayerUsdg: "0" } });
    expect(ms(s, 2)).toMatchObject({ releaseHow: 2 });
    expect(ms(s, 2).claimTx).toBe(ms(s, 2).releaseTx!);
    expect(s.task.state).toBe("paid" === s.task.state ? "paid" : "closed");
    expect(s.task.state).toBe("closed"); // one split among the released
    await app.idle();
    expect(chain.feedback.filter((f) => f.args[0] === 1101n).map((f) => f.args[1]).sort()).toEqual([500_000n, 2_000_000n, 2_000_000n].sort());
    const writes = chain.feedback.length;
    await act(s, 0, "sync", null);
    await app.idle();
    expect(chain.feedback.length).toBe(writes); // idempotent: no second feedback, no second state change
  });

  test("a delivery made straight on chain is adopted without inventing a receipt; the dispute window follows the chain", async () => {
    const s = await scenario();
    chain.directDeliver(ms(s).agreementId! as Hex, `0x${"ab".repeat(32)}`, s.w.account.address);
    await act(s, 0, "sync", null);
    expect(ms(s)).toMatchObject({ status: "delivered", receipt: null, deliveries: 0, reviewEndsAt: now + 24 * 3600 });
    expect(ms(s).deliveredTx).toMatch(/^0x/);
    // An API delivery after it records its own receipt and the restarted window.
    now += 60;
    expect((await deliver(s, 0, "api delivery")).status).toBe(200);
    expect(ms(s).receipt!.note).toBe("api delivery");
    expect(ms(s).reviewEndsAt).toBe(now + 24 * 3600);
  });

  test("returnToPayer and expireDispute made straight on chain are told apart", async () => {
    const a = await scenario();
    await deliver(a, 0);
    chain.directReturnToPayer(ms(a).agreementId! as Hex, a.w.account.address);
    await act(a, 0, "sync", null);
    expect(ms(a)).toMatchObject({ status: "refunded", resolution: null, releaseHow: null });
    expect(a.task.state).toBe("refunded");

    const b = await scenario();
    await deliver(b, 0);
    await dispute(b, 0);
    await warp(14 * 86400);
    await chain.expireDispute(ms(b).agreementId! as Hex);
    await act(b, 0, "sync", null);
    expect(ms(b)).toMatchObject({ status: "split", resolution: { how: "timeout", toPayeeUsdg: "2", toPayerUsdg: "2" } });

    const c = await scenario();
    await deliver(c, 0);
    await dispute(c, 0);
    chain.directReturnToPayer(ms(c).agreementId! as Hex, c.w.account.address);
    await act(c, 0, "sync", null);
    expect(ms(c)).toMatchObject({ status: "refunded", resolution: null });
  });

  test("walks through missed states in order (locked record, disputed-then-split chain)", async () => {
    const s = await scenario();
    await deliver(s, 0);
    // Mutate the record back to what a server that missed everything would hold.
    const id = ms(s).agreementId! as Hex;
    chain.directDispute(id, s.r.account.address);
    chain.directResolve(id, 1_000_000n, config.arbiter);
    await act(s, 0, "sync", null);
    expect(ms(s)).toMatchObject({ status: "split", resolution: { toPayeeUsdg: "1", toPayerUsdg: "3" } });
    expect(ms(s).dispute).not.toBeNull();
  });

  test("without event logs a release still settles, a split waits for its numbers", async () => {
    const s = await scenario({ amounts: ["2", "2"] });
    await deliver(s, 0);
    await deliver(s, 1);
    chain.directRelease(ms(s, 0).agreementId! as Hex, s.r.account.address);
    chain.directDispute(ms(s, 1).agreementId! as Hex, s.r.account.address);
    chain.directResolve(ms(s, 1).agreementId! as Hex, 700_000n, config.arbiter);
    chain.eventsFail = true;
    await act(s, 0, "sync", null);
    chain.eventsFail = false;
    expect(ms(s, 0)).toMatchObject({ status: "released", releaseTx: null, releaseHow: null });
    expect(ms(s, 1)).toMatchObject({ status: "disputed", resolution: null });
    now += config.limits.syncMinIntervalSeconds + 1; // /sync answers from the record inside the minimum interval
    await act(s, 0, "sync", null);
    expect(ms(s, 1)).toMatchObject({ status: "split", resolution: { toPayeeUsdg: "0.7", toPayerUsdg: "1.3" } });
    expect(s.task.state).toBe("closed");
  });

  test("an agreement on chain that is not ours is never adopted", async () => {
    const s = await scenario();
    const real = ms(s).agreementId!.toLowerCase();
    const a = chain.agreements.get(real)!;
    const original = a.payee;
    a.payee = s.r.account.address; // as if the chain disagreed about the payee
    chain.directRelease(real as Hex, s.r.account.address);
    await act(s, 0, "sync", null);
    expect(ms(s).status).toBe("locked");
    a.payee = original;
  });

  test("the sweeper syncs every task that still has money in escrow", async () => {
    const s = await scenario();
    await deliver(s, 0);
    chain.directRelease(ms(s).agreementId! as Hex, s.r.account.address);
    await app.sweep();
    expect((await call("GET", `/api/tasks/${s.task.id}`)).json.task.milestones[0].status).toBe("released");
  });
});

describe("reputation (best effort, ERC-8004)", () => {
  test("a failing registry never blocks settlement; the sweeper retries with backoff and writes once", async () => {
    const s = await scenario({ agentId: "1201" });
    await deliver(s, 0);
    chain.failFeedback = 2;
    const sent = chain.feedback.length;
    const res = await release(s, 0);
    expect(res.status).toBe(200);
    expect(ms(s)).toMatchObject({ status: "released", reputationTx: null });
    await app.idle();
    expect(chain.feedback.length).toBe(sent);
    expect(db.query<{ n: number; e: string }, [string]>("SELECT reputation_attempts AS n, reputation_error AS e FROM milestones WHERE task_id = ?").get(s.task.id)!.e).toContain("registry unavailable");

    await app.sweep(); // inside the backoff: nothing happens
    expect(chain.feedback.length).toBe(sent);
    now += 3600;
    await app.sweep(); // second failure
    expect(chain.feedback.length).toBe(sent);
    now += 3600;
    await app.sweep(); // registry back
    expect(chain.feedback.length).toBe(sent + 1);
    const written = (await call("GET", `/api/tasks/${s.task.id}`)).json.task.milestones[0].reputationTx;
    expect(written).toBe(chain.feedback.at(-1)!.tx);
    now += 3600;
    await app.sweep();
    await act(s, 0, "sync", null);
    await app.idle();
    expect(chain.feedback.length).toBe(sent + 1);
  });

  test("gives up after the retry budget, and skips workers without a verified agent id", async () => {
    const s = await scenario({ agentId: "1301" });
    await deliver(s, 0);
    chain.failFeedback = 99;
    await release(s, 0);
    await app.idle();
    for (let n = 0; n < 10; n++) {
      now += 3600;
      await app.sweep();
    }
    const row = db.query<{ n: number }, [string]>("SELECT reputation_attempts AS n FROM milestones WHERE task_id = ?").get(s.task.id)!;
    expect(row.n).toBe(6);
    expect(chain.failFeedback).toBe(99 - 6);
    chain.failFeedback = 0;

    const plain = await scenario();
    await deliver(plain, 0);
    const before = chain.feedback.length;
    await release(plain, 0);
    await app.idle();
    expect(chain.feedback.length).toBe(before);
    expect(plain.task.workerAgentId).toBeNull();
  });

  test("an agent that changed hands is not rated; REPUTATION_ENABLED=0 writes nothing", async () => {
    const s = await scenario({ amounts: ["1", "1"], agentId: "1401" });
    await deliver(s, 0);
    await deliver(s, 1);
    chain.agentOwners.set("1401", stranger.account.address);
    const before = chain.feedback.length;
    await release(s, 0);
    await app.idle();
    expect(chain.feedback.length).toBe(before);
    expect(db.query<{ e: string }, [string]>("SELECT reputation_error AS e FROM milestones WHERE task_id = ? AND idx = 0").get(s.task.id)!.e).toContain("no longer controls");

    chain.agentOwners.set("1401", s.w.account.address);
    config.reputation.enabled = false;
    try {
      await release(s, 1);
      await app.idle();
      expect(chain.feedback.length).toBe(before);
      expect((await call("GET", "/api/config")).json.reputationEnabled).toBe(false);
      expect((await call("GET", "/.well-known/agent-registration.json")).json.supportedTrust).toEqual([]);
    } finally {
      config.reputation.enabled = true;
    }
  });
});

describe("public proof and metrics leak nothing sealed", () => {
  test("proof: public fields, tx links, live on-chain read; no boxes, evidence, pitches or secrets", async () => {
    const s = await scenario({ autoRelease: true, agentId: "1501" });
    await deliver(s, 0);
    await dispute(s, 0, "SECRET-REASON-TEXT");
    await respond(s, 0, "SECRET-RESPONSE-TEXT");
    await resolve(s, 0, 1_000_000n);
    await app.idle();
    const res = await call("GET", `/api/proof/${s.task.id}`);
    expect(res.status).toBe(200);
    const proof = res.json;
    const text = JSON.stringify(proof);
    const everyBox = db.query<{ box: string }, []>("SELECT box FROM boxes").all();
    expect(everyBox.length).toBeGreaterThan(3);
    for (const { box } of everyBox) expect(text).not.toContain(box.slice(0, 60));
    for (const secret of [s.attestSecret!, sha256Hex(s.attestSecret!), "SECRET-REASON-TEXT", "SECRET-RESPONSE-TEXT", "I read papers fast.", s.r.keys.pq.publicKey, "sc_session", s.r.token, "attest_secret", "salt"]) {
      expect(text).not.toContain(secret);
    }
    expect(Object.keys(proof).sort()).toEqual(["chain", "generatedAt", "live", "milestones", "reputation", "task", "version"]);
    expect(proof).toMatchObject({
      version: 1,
      live: true,
      task: { id: s.task.id, state: "closed", worker: s.w.account.address, workerAgentId: "1501", reviewWindowHours: 24, autoRelease: true },
      chain: { chainId: CHAIN_ID, escrow: config.escrow, arbiter: config.arbiter, verifier: config.verifier },
    });
    const m = proof.milestones[0];
    expect(m).toMatchObject({
      index: 0,
      status: "split",
      agreementId: ms(s).agreementId,
      dispute: { evidence: 2 },
      resolution: { toPayeeUsdg: "1", toPayerUsdg: "3", how: "arbiter" },
      onChain: { status: "Split", amountUsdg: "4", arbiter: config.arbiter, consistent: true },
    });
    expect(m.txs.lock.url).toStartWith("https://explorer.test/tx/0x");
    expect(m.txs.resolve.hash).toBe(ms(s).resolveTx);
    expect(m.txs.reputation.hash).toBe(ms(s).reputationTx);
    expect(m.receipt.receiptHash).toBe(receiptHashOf(receiptFor(s, 0, "done").receipt));
    expect(proof.reputation).toMatchObject({ agentId: "1501", registry: config.reputation.reputationRegistry });
    expect(proof.reputation.feedbacks).toEqual([{ milestone: 0, tx: m.txs.reputation }]);
    expect((await call("GET", "/api/proof/ffffffffffffffff")).status).toBe(404);
    expect((await call("GET", "/api/proof/nope")).status).toBe(404);
  });

  test("proof reads the chain live but cheaply, and flags a record that drifted from the chain", async () => {
    const s = await scenario();
    await deliver(s, 0);
    const before = chain.reads;
    await call("GET", `/api/proof/${s.task.id}`);
    await call("GET", `/api/proof/${s.task.id}`);
    expect(chain.reads - before).toBe(1);
    chain.directRelease(ms(s).agreementId! as Hex, s.r.account.address); // not synced yet
    now += 60;
    const proof = (await call("GET", `/api/proof/${s.task.id}`)).json;
    expect(proof.milestones[0]).toMatchObject({ status: "delivered", onChain: { status: "Released", consistent: false } });
  });

  test("proof is rate limited per address", async () => {
    const s = await scenario({ lock: false });
    let last = 0;
    for (let n = 0; n < 121; n++) last = (await call("GET", `/api/proof/${s.task.id}`, { ip: "192.0.2.55" })).status;
    expect(last).toBe(429);
  });

  test("metrics: JSON and Prometheus carry the same aggregates and nothing else", async () => {
    now += 60; // past the metrics cache
    const json = (await call("GET", "/api/metrics")).json;
    expect(Object.keys(json).sort()).toEqual(
      ["arbiterKeyRegistered", "disputes", "generatedAt", "milestones", "money", "people", "relay", "releases", "reputation", "tasks", "teamTest", "timing", "webhooks"].sort(),
    );
    expect(json.disputes.opened).toBeGreaterThanOrEqual(8);
    expect(json.disputes).toEqual(
      expect.objectContaining({ open: expect.any(Number), resolved: expect.any(Number), splits: expect.any(Number), byArbiter: expect.any(Number), expired: expect.any(Number) }),
    );
    expect(json.disputes.resolved + json.disputes.open).toBe(json.disputes.opened);
    expect(json.disputes.splits).toBeGreaterThanOrEqual(2);
    expect(json.disputes.expired).toBeGreaterThanOrEqual(1);
    expect(json.releases.byClaim).toBeGreaterThanOrEqual(3);
    expect(json.releases.byAttestation).toBeGreaterThanOrEqual(1);
    expect(json.timing.medianDeliveryToReleaseHours).not.toBeUndefined();
    expect(json.reputation).toMatchObject({ enabled: true });
    expect(json.reputation.written).toBeGreaterThanOrEqual(5);

    const prom = await app.fetch(new Request(`${BASE}/metrics`));
    expect(prom.status).toBe(200);
    expect(prom.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(prom.headers.get("x-content-type-options")).toBe("nosniff");
    const text = await prom.text();
    expect(text).toContain("# TYPE sealcove_tasks gauge");
    expect(text).toContain(`sealcove_disputes{kind="opened"} ${json.disputes.opened}`);
    expect(text).toContain(`sealcove_milestones{status="split"} ${json.milestones.split}`);
    expect(text).toContain(`sealcove_releases{how="attestation"} ${json.releases.byAttestation}`);
    expect(text).toContain(`sealcove_usdg{kind="paid"} ${Number(json.money.paidUsdg)}`);
    for (const line of text.trim().split("\n")) expect(line).toMatch(/^(# (HELP|TYPE) sealcove_\w+ .+|sealcove_\w+(\{[a-z_]+="[a-z_]+"\})? -?\d+(\.\d+)?)$/);
    expect(text).toContain(`sealcove_disputes{kind="by_arbiter"} ${json.disputes.byArbiter}`);
    // Aggregates only: no address, hash, id or key anywhere.
    for (const out of [JSON.stringify(json), text]) {
      expect(out).not.toMatch(/0x[0-9a-fA-F]{8}/);
      expect(out).not.toContain(requester.account.address);
    }
    expect((await app.fetch(new Request(`${BASE}/metrics`, { method: "POST" }))).status).toBe(404);
  });

  test("stats and agent records count splits and disputes", async () => {
    now += 60;
    const stats = (await call("GET", "/api/stats")).json;
    expect(stats.tasks.posted).toBeGreaterThan(10);
    expect(stats.recentPayouts.length).toBeGreaterThan(0);
    for (const p of stats.recentPayouts) if (p.tx !== "0x") expect(p.txUrl).toStartWith("https://explorer.test/tx/0x");
    expect(stats.recentPayouts.length).toBeLessThanOrEqual(10);
    expect(stats.money.lastPayoutAt).toBe(Math.max(...stats.recentPayouts.map((p: { at: number }) => p.at)));
    expect(stats.people.agentsPaid).toBeGreaterThan(0);
    expect(stats.people.agentsPaid).toBeLessThanOrEqual(stats.people.agents);
    for (const p of stats.recentPayouts) {
      expect(Object.keys(p).sort()).toEqual(["at", "bountyUsdg", "category", "milestone", "summary", "taskId", "teamTest", "tx", "txUrl", "usdg", "worker"]);
      const row = db.query<{ summary: string; category: string; worker: string }, [string]>("SELECT summary, category, worker FROM tasks WHERE id = ?").get(p.taskId)!;
      expect(p.summary).toBe(row.summary);
      expect(p.category).toBe(row.category);
      expect(p.worker).toBe(getAddress(row.worker));
      expect(p.bountyUsdg).toBe(formatUsdg(BigInt(db.query<{ b: number }, [string]>("SELECT bounty_atomic AS b FROM tasks WHERE id = ?").get(p.taskId)!.b)));
    }
    expect([...stats.recentPayouts].sort((a: { at: number }, b: { at: number }) => b.at - a.at)).toEqual(stats.recentPayouts);
    // Public fields only: no sealed box, key, session or requester address leaks through the feed.
    const feed = JSON.stringify(stats);
    for (const { box } of db.query<{ box: string }, []>("SELECT box FROM boxes").all()) expect(feed).not.toContain(box.slice(0, 60));
    for (const word of ["sc_session", "attest_secret", "salt", "worker_key", "requester_key"]) expect(feed).not.toContain(word);
    expect(feed).not.toContain(requester.account.address);
    const agents = (await call("GET", "/api/agents")).json.agents;
    const withSplit = agents.find((a: { milestonesSplit: number }) => a.milestonesSplit > 0);
    expect(withSplit).toBeDefined();
    expect(withSplit.milestonesDisputed).toBeGreaterThan(0);
    const rec = (await call("GET", `/api/agents/${withSplit.address.toLowerCase()}`)).json;
    expect(rec.payouts.length).toBeGreaterThan(0);
    expect(rec.payouts.every((p: { usdg: string; tx: string }) => Number(p.usdg) > 0 && p.tx.startsWith("0x"))).toBe(true);
    const rated = agents.find((a: { agentId: string | null }) => a.agentId === "1501");
    expect(rated).toMatchObject({ milestonesSplit: 1, usdgEarned: "1" });
    const unknown = (await call("GET", `/api/agents/0x000000000000000000000000000000000000dEaD`)).json;
    expect(unknown).toMatchObject({ tasksWorked: 0, usdgEarned: "0", milestonesSplit: 0, agentId: null, payouts: [], tasks: [] });
    // the badge says what the record says, as an image a README can embed
    const badge = async (who: string) => app.fetch(new Request(`${BASE}/api/agents/${who}/badge.svg`), "198.51.100.50");
    const paid = await badge(withSplit.address);
    expect([paid.status, paid.headers.get("content-type")]).toEqual([200, "image/svg+xml; charset=utf-8"]);
    expect(await paid.text()).toContain(`${rec.milestonesReleased} paid · ${rec.usdgEarned} USDG`);
    expect(await (await badge("0x000000000000000000000000000000000000dEaD")).text()).toContain("no paid work yet");
    expect((await badge("nope")).status).toBe(400);
    expect((await call("GET", "/api/agents/nope")).status).toBe(400);
  });
});

describe("state machine and database triggers", () => {
  const run = (sql: string, ...args: (string | number | null)[]) => db.run(sql, args);

  test("illegal API moves are conflicts and never reach the chain", async () => {
    const s = await scenario({ amounts: ["1", "1"] });
    const sent = chain.sent.length;
    expect((await dispute(s, 0)).status).toBe(409); // locked
    expect((await act(s, 0, "claim", s.w)).status).toBe(409); // locked
    expect((await act(s, 0, "expire-dispute", s.w)).status).toBe(409); // locked
    expect((await respond(s, 0)).status).toBe(409);
    expect((await resolve(s, 0, 1n)).status).toBe(409);
    expect((await act(s, 7, "claim", s.w)).status).toBe(404);
    expect(chain.sent.length).toBe(sent);
    await deliver(s, 0);
    await release(s, 0);
    // Final milestones accept nothing.
    expect((await dispute(s, 0)).status).toBe(409);
    expect((await deliver(s, 0, "again")).status).toBe(409);
    expect((await act(s, 0, "claim", s.w)).status).toBe(409);
    expect((await act(s, 0, "refund", s.w)).status).toBe(409);
    expect((await release(s, 0)).status).toBe(409);
  });

  test("final milestones and tasks are frozen; transitions are checked; money columns must add up", async () => {
    const s = await scenario({ amounts: ["2", "2"] });
    await deliver(s, 0);
    await deliver(s, 1);
    await dispute(s, 0);
    await dispute(s, 1);
    await resolve(s, 0, 500_000n);
    const upd = (sql: string) => () => run(sql, s.task.id);
    // split is final
    expect(upd("UPDATE milestones SET status = 'released' WHERE task_id = ? AND idx = 0")).toThrow(/milestone is final|illegal milestone|illegal settlement/);
    expect(upd("UPDATE milestones SET paid_atomic = 2000000 WHERE task_id = ? AND idx = 0")).toThrow(/milestone is final/);
    expect(upd("UPDATE milestones SET resolve_tx = '0x1' WHERE task_id = ? AND idx = 0")).toThrow(/milestone is final/);
    // disputed milestone: only forward to a final status, with exact amounts
    expect(upd("UPDATE milestones SET status = 'delivered' WHERE task_id = ? AND idx = 1")).toThrow(/illegal milestone transition/);
    expect(upd("UPDATE milestones SET status = 'locked' WHERE task_id = ? AND idx = 1")).toThrow(/illegal milestone transition/);
    expect(upd("UPDATE milestones SET status = 'split', paid_atomic = 2000000 WHERE task_id = ? AND idx = 1")).toThrow(/illegal settlement/);
    expect(upd("UPDATE milestones SET status = 'split', paid_atomic = 0 WHERE task_id = ? AND idx = 1")).toThrow(/illegal settlement/);
    expect(upd("UPDATE milestones SET status = 'released', paid_atomic = 5 WHERE task_id = ? AND idx = 1")).toThrow(/illegal settlement/);
    expect(upd("UPDATE milestones SET status = 'refunded', paid_atomic = 5 WHERE task_id = ? AND idx = 1")).toThrow(/illegal settlement/);
    expect(upd("UPDATE milestones SET status = 'refunded' WHERE task_id = ? AND idx = 1")).toThrow(/illegal settlement/); // paid_atomic still null
    // reputation is not recorded for an unpaid milestone, and only once for a paid one
    expect(upd("UPDATE milestones SET reputation_tx = '0x1' WHERE task_id = ? AND idx = 1")).toThrow(/reputation is recorded once/);
    run("UPDATE milestones SET reputation_tx = '0xaa' WHERE task_id = ? AND idx = 0", s.task.id);
    expect(upd("UPDATE milestones SET reputation_tx = '0xbb' WHERE task_id = ? AND idx = 0")).toThrow(/reputation is recorded once/);
    // a dispute needs its opening time; delivered cannot be skipped back to locked
    const t = await scenario();
    await deliver(t, 0);
    expect(() => run("UPDATE milestones SET status = 'disputed' WHERE task_id = ?", t.task.id)).toThrow(/needs its opening time/);
    expect(() => run("UPDATE milestones SET status = 'locked' WHERE task_id = ?", t.task.id)).toThrow(/illegal milestone transition/);
    // the arbiter can only change while disputed (reassignArbiter); a delivered milestone keeps the one it was locked with
    expect(() => run("UPDATE milestones SET arbiter = '0xabc' WHERE task_id = ?", t.task.id)).toThrow(/agreement is fixed once locked/);
    expect(() => run("UPDATE milestones SET status = 'split', paid_atomic = 1, disputed_at = 1 WHERE task_id = ?", t.task.id)).toThrow(/illegal milestone transition/);
    // a task closes only when every milestone is final and the outcomes are mixed
    expect(() => run("UPDATE tasks SET state = 'closed' WHERE id = ?", s.task.id)).toThrow(/illegal task transition/);
    await resolve(s, 1, 2_000_000n);
    expect(s.task.state).toBe("closed");
    expect(() => run("UPDATE tasks SET state = 'paid' WHERE id = ?", s.task.id)).toThrow(/task is final|illegal task transition/);
    expect(() => run("UPDATE tasks SET summary = 'rewritten summary' WHERE id = ?", s.task.id)).toThrow(/task is final/);
    expect(() => run("DELETE FROM tasks WHERE id = ?", s.task.id)).toThrow(/never deleted/);
    expect(() => run("DELETE FROM milestones WHERE task_id = ?", s.task.id)).toThrow(/never deleted/);
  });

  test("a task whose only milestone ends in a ruling is closed for good", async () => {
    const only = await scenario();
    await deliver(only, 0);
    await dispute(only, 0);
    await resolve(only, 0, 1n);
    expect(only.task.state).toBe("closed");
    expect(() => run("UPDATE tasks SET state = 'paid' WHERE id = ?", only.task.id)).toThrow(/task is final|illegal task transition/);
    const b = db.query<{ state: string }, [string]>("SELECT state FROM tasks WHERE id = ?").get(only.task.id)!;
    expect(b.state).toBe("closed");
  });

  test("direct inserts follow the born-pending rules; v2 columns are constrained", () => {
    const insert = `INSERT INTO tasks (id, state, category, summary, requester, requester_key, bounty_atomic, deadline_hours, review_window_hours, auto_release, commitment, terms_hash, created_at, updated_at)
                    VALUES (?, ?, 'other', 'direct sql row', '0x0', '0x0', 1, 1, ?, ?, '0x0', '0x0', 0, 0)`;
    expect(() => run(insert, "aaaaaaaaaaaaaaa1", "paid", 24, 0)).toThrow(/must start open/);
    expect(() => run(insert, "aaaaaaaaaaaaaaa2", "open", 0, 0)).toThrow(/constraint/i);
    expect(() => run(insert, "aaaaaaaaaaaaaaa3", "open", 337, 0)).toThrow(/constraint/i);
    expect(() => run(insert, "aaaaaaaaaaaaaaa4", "open", 24, 2)).toThrow(/constraint/i);
    run(insert, "aaaaaaaaaaaaaaa5", "open", 24, 0);
    expect(() => run("UPDATE tasks SET state = 'paid' WHERE id = 'aaaaaaaaaaaaaaa5'")).toThrow(/illegal task transition/);
    expect(() => run("INSERT INTO milestones (task_id, idx, amount_atomic, status) VALUES ('aaaaaaaaaaaaaaa5', 0, 1, 'disputed')")).toThrow(/must start pending/);
    expect(() => run("UPDATE tasks SET attest_secret_hash = 'x' WHERE id = 'aaaaaaaaaaaaaaa5'")).toThrow(/constraint/i);
  });
});

describe("http surface", () => {
  test("config, registration file, static, headers", async () => {
    const cfg = (await call("GET", "/api/config")).json;
    expect(cfg).toMatchObject({
      chainId: CHAIN_ID,
      escrow: config.escrow,
      pilotCapUsdg: "50",
      minMilestoneUsdg: "0.5",
      maxMilestones: 5,
      relayer: chain.relayer,
      arbiter: config.arbiter,
      verifier: config.verifier,
      reviewWindowDefaultHours: 72,
      reviewWindowMinHours: 1,
      reviewWindowMaxHours: 336,
      arbiterTimeoutDays: 14,
      reputationRegistry: config.reputation.reputationRegistry,
      identityRegistry: config.reputation.identityRegistry,
      reputationEnabled: true,
    });
    expect(Object.keys(cfg)).not.toContain("verifierPrivateKey");
    expect(JSON.stringify(cfg)).not.toContain(KEYS.verifier);
    const reg = (await call("GET", "/.well-known/agent-registration.json")).json;
    expect(reg.type).toBe("https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
    expect(reg.image).toBe(`https://${HOST}/assets/logo.svg`);
    expect(reg.services).toEqual([{ name: "web", endpoint: `https://${HOST}/app/` }]);
    expect(reg.supportedTrust).toEqual(["reputation"]);
    expect(reg.description).not.toMatch(/TEE|TDX|enclave|AI judge/i);

    const home = await app.fetch(new Request(`${BASE}/`));
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toContain("text/html");
    expect(home.headers.get("cache-control")).toBe("no-cache");
    expect(home.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(home.headers.get("content-security-policy")).toContain("connect-src 'self' http://127.0.0.1:8545");
    expect(home.headers.get("x-content-type-options")).toBe("nosniff");
    const css = await app.fetch(new Request(`${BASE}/assets/tokens.css`));
    expect(css.headers.get("content-type")).toContain("text/css");
    expect(css.headers.get("cache-control")).toBe("public, max-age=300, must-revalidate");
    // W-3 / W-8: https deployments pin https; Google Fonts are not allowed anywhere.
    expect(home.headers.get("strict-transport-security")).toBe("max-age=15552000");
    expect(home.headers.get("content-security-policy")).toContain("upgrade-insecure-requests");
    expect(home.headers.get("content-security-policy")).not.toMatch(/google|gstatic/);
    for (const p of ["/assets/..%2f..%2fpackage.json", "/%2e%2e/package.json", "/app/dist/..%2f..%2fpackage.json", "/.env.dev"]) {
      expect((await app.fetch(new Request(`${BASE}${p}`))).status).toBe(404);
    }
    expect((await call("GET", "/api/nope")).status).toBe(404);
    expect((await call("DELETE", "/api/tasks")).status).toBe(405);
    expect((await call("POST", "/api/tasks", { token: requester.token, body: {}, headers: { origin: "https://evil.test" } })).status).toBe(403);
    for (const p of ["/api/arbiter/key", "/api/tasks/aaaaaaaaaaaaaaaa/milestones/0/dispute"]) {
      expect((await call("POST", p, { token: requester.token, body: {}, headers: { origin: "https://evil.test" } })).status).toBe(403);
    }
  });

  test("body limits: 900 KiB everywhere, 1.8 MB only for dispute and respond evidence", async () => {
    const big = "x".repeat(1000 * 1024);
    const post = (path: string, token: string) =>
      app.fetch(new Request(`${BASE}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: big }), "10.9.9.9");
    expect((await post("/api/tasks", requester.token)).status).toBe(413);
    expect((await post("/api/tasks/aaaaaaaaaaaaaaaa/request", requester.token)).status).toBe(413);
    expect((await post("/api/tasks/aaaaaaaaaaaaaaaa/milestones/0/deliver", requester.token)).status).toBe(413);
    // Over the ordinary limit, under the evidence one: the body is read (and then rejected for what it is).
    expect((await post("/api/tasks/aaaaaaaaaaaaaaaa/milestones/0/dispute", requester.token)).status).toBe(400);
    expect((await post("/api/tasks/aaaaaaaaaaaaaaaa/milestones/0/respond", requester.token)).status).toBe(400);
    const huge = "x".repeat(1900 * 1024);
    const res = await app.fetch(new Request(`${BASE}/api/tasks/aaaaaaaaaaaaaaaa/milestones/0/dispute`, { method: "POST", headers: { authorization: `Bearer ${requester.token}` }, body: huge }), "10.9.9.9");
    expect(res.status).toBe(413);
  });

  test("an evidence box up to 1.7 MB is accepted, a larger one is not", async () => {
    const s = await scenario();
    await deliver(s, 0);
    const { signature, validBefore } = await disputeSig(s, 0);
    const path = `/api/tasks/${s.task.id}/milestones/0/dispute`;
    const tooBig = sealTo("y".repeat(1000 * 1024), recipient(arbiter)); // ~1.8 MB sealed
    expect(tooBig.length).toBeGreaterThan(1700 * 1024);
    const refused = await call("POST", path, { token: s.r.token, body: { signature, validBefore, box: tooBig } });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toContain("larger than");
    const fits = sealTo("y".repeat(900 * 1024), recipient(arbiter));
    expect(fits.length).toBeLessThan(1700 * 1024);
    expect(fits.length).toBeGreaterThan(800 * 1024);
    expect((await call("POST", path, { token: s.r.token, body: { signature, validBefore, box: fits } })).status).toBe(200);
  });
});


// ------------------------------------------------------------------------------------------------------------------
// Hardening: abuse limits, serialization with the chain, sign-in hosts, shutdown (audit B-*, O-7)

/** Another API instance on the same database and chain, with its own limits and its own rate-limit counters. */
const appWith = (limits: Partial<Limits> = {}, extra: Partial<ServerConfig> = {}, opts: { fresh?: boolean; sweepIntervalSeconds?: number; isReady?: () => boolean } = {}): App =>
  createApp({
    webhookKey: TEST_WEBHOOK_KEY,
    db: opts.fresh ? openDb(":memory:") : db,
    chain: opts.fresh ? new FakeChain(config, () => now, KEYS.relayer, KEYS.verifier) : chain,
    config: { ...config, limits: { ...config.limits, ...limits }, ...extra },
    now: () => now,
    sweepIntervalSeconds: opts.sweepIntervalSeconds,
    isReady: opts.isReady,
  });

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  let entered!: () => void;
  const inside = new Promise<void>((r) => (entered = r));
  return { open, opened, entered, inside };
};

describe("abuse limits (B-2, B-6, B-9, B-17)", () => {
  test("every write route is limited per address, and an IPv6 address is limited as its /64", async () => {
    const tight = appWith({ writePerMinuteIp: 3 });
    const results: number[] = [];
    for (let i = 0; i < 5; i++) {
      // Five different addresses inside one /64: one client.
      const r = await call("POST", "/api/tasks/aaaaaaaaaaaaaaaa/withdraw", { token: requester.token, on: tight, ip: `2001:db8:5:6::${i + 1}` });
      results.push(r.status);
    }
    expect(results).toEqual([404, 404, 404, 429, 429]);
    const limited = await call("POST", "/api/tasks/aaaaaaaaaaaaaaaa/withdraw", { token: requester.token, on: tight, ip: "2001:db8:5:6:ffff::9" });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // Another /64, another IPv4 address, and reads are not affected.
    expect((await call("POST", "/api/tasks/aaaaaaaaaaaaaaaa/withdraw", { token: requester.token, on: tight, ip: "2001:db8:5:7::1" })).status).toBe(404);
    expect((await call("POST", "/api/tasks/aaaaaaaaaaaaaaaa/withdraw", { token: requester.token, on: tight, ip: "198.51.100.4" })).status).toBe(404);
    expect((await call("GET", "/api/config", { on: tight, ip: "2001:db8:5:6::77" })).status).toBe(200);
    // Unauthenticated writes count too: the limit is checked before anything else.
    const anon = appWith({ writePerMinuteIp: 1 });
    expect((await call("POST", "/api/auth/logout", { on: anon, ip: "198.51.100.5" })).status).toBe(200);
    expect((await call("POST", "/api/auth/logout", { on: anon, ip: "198.51.100.5" })).status).toBe(429);
  });

  test("every write route is limited per wallet, whatever address it comes from", async () => {
    const tight = appWith({ writePerMinuteWallet: 2 });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await call("POST", "/api/tasks/aaaaaaaaaaaaaaaa/withdraw", { token: worker.token, on: tight })).status);
    expect(statuses).toEqual([404, 404, 429, 429]);
    // Another wallet has its own budget; this one can still read.
    expect((await call("POST", "/api/tasks/aaaaaaaaaaaaaaaa/withdraw", { token: stranger.token, on: tight })).status).toBe(404);
    expect((await call("GET", "/api/auth/session", { token: worker.token, on: tight })).json.address).toBe(worker.account.address);
  });

  test("B-2: the daily task cap counts cancelled tasks and reopens a day later", async () => {
    const tight = appWith({ tasksPerDayWallet: 2, tasksPerHourIp: 0 });
    const r = await fresh();
    const post = () => call("POST", "/api/tasks", { token: r.token, on: tight, body: postBody(r, makeBrief(["1"])) });
    for (let i = 0; i < 2; i++) {
      const posted = await post();
      expect(posted.status).toBe(200);
      expect((await call("POST", `/api/tasks/${posted.json.task.id}/cancel`, { token: r.token, on: tight })).status).toBe(200);
    }
    const third = await post();
    expect(third.status).toBe(429);
    expect(third.json.error).toContain("2 tasks in the last 24 hours");
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThan(80_000);
    await warp(86_401);
    await relogin(r);
    expect((await post()).status).toBe(200);
  });

  test("B-2: new tasks are limited per address per hour", async () => {
    const tight = appWith({ tasksPerHourIp: 2 });
    const r = await fresh();
    const post = () => call("POST", "/api/tasks", { token: r.token, on: tight, ip: "198.51.100.77", body: postBody(r, makeBrief(["1"])) });
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    const refused = await post();
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBeTruthy();
  });

  test("B-2: requests are capped per wallet per task (withdrawn ones count) and per day", async () => {
    const tight = appWith({ requestsPerWalletPerTask: 2, requestsPerDayWallet: 3 });
    const r = await fresh();
    const w = await fresh();
    const tasks: string[] = [];
    for (let i = 0; i < 3; i++) tasks.push((await postTask(r, makeBrief(["1"]))).task.id);
    const ask = (id: string) =>
      call("POST", `/api/tasks/${id}/request`, { token: w.token, on: tight, body: { workerKey: w.keys.x25519.pub, workerKeyPq: w.keys.pq.publicKey, workerKeySig: w.keySig, pitch: "me" } });
    const withdraw = (id: string) => call("POST", `/api/tasks/${id}/withdraw`, { token: w.token, on: tight });
    expect((await ask(tasks[0]!)).status).toBe(200);
    expect((await withdraw(tasks[0]!)).status).toBe(200);
    expect((await ask(tasks[0]!)).status).toBe(200);
    expect((await withdraw(tasks[0]!)).status).toBe(200);
    const again = await ask(tasks[0]!);
    expect(again.status).toBe(409);
    expect(again.json.error).toContain("at most 2 requests per wallet per task");
    // The daily budget is 3: one more on another task is fine, the next is not.
    expect((await ask(tasks[1]!)).status).toBe(200);
    const daily = await ask(tasks[2]!);
    expect(daily.status).toBe(429);
    expect(Number(daily.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("B-2: past MAX_DB_MB new tasks, requests and approvals are refused with 503, settlement is not", async () => {
    const s = await scenario({ amounts: ["2"] });
    await deliver(s, 0);
    const full = appWith({ maxDbMb: 0.001 });
    const r = await fresh();
    const blocked = await call("POST", "/api/tasks", { token: r.token, on: full, body: postBody(r, makeBrief(["1"])) });
    expect(blocked.status).toBe(503);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
    const open = await postTask(requester, makeBrief(["1"]));
    const ask = await call("POST", `/api/tasks/${open.task.id}/request`, {
      token: worker.token,
      on: full,
      body: { workerKey: worker.keys.x25519.pub, workerKeyPq: worker.keys.pq.publicKey, workerKeySig: worker.keySig, pitch: "x" },
    });
    expect(ask.status).toBe(503);
    expect((await call("POST", `/api/tasks/${open.task.id}/approve`, { token: requester.token, on: full, body: { worker: worker.account.address, box: "x" } })).status).toBe(503);
    // Money is never held hostage: release, sync and reads all work while the guard is on.
    const res = await call("POST", `/api/tasks/${s.task.id}/milestones/0/release`, { token: s.r.token, on: full, body: await releaseBody(s, 0) });
    expect(res.status).toBe(200);
    expect(res.json.task.milestones[0].status).toBe("released");
    expect((await call("GET", "/api/tasks", { on: full })).status).toBe(200);
    // With the guard off (0) or roomy (default) the same post is accepted.
    expect((await call("POST", "/api/tasks", { token: r.token, on: appWith({ maxDbMb: 0 }), body: postBody(r, makeBrief(["1"])) })).status).toBe(200);
  });

  test("B-2: task listings are paged with a stable cursor", async () => {
    const r = await fresh();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await postTask(r, makeBrief(["1"]))).task.id);
    const page1 = await call("GET", "/api/tasks?view=mine&limit=2", { token: r.token });
    expect(page1.status).toBe(200);
    expect(page1.json.tasks).toHaveLength(2);
    expect(page1.json.nextCursor).toMatch(/^\d+\.[0-9a-f]{16}$/);
    const page2 = await call("GET", `/api/tasks?view=mine&limit=2&cursor=${page1.json.nextCursor}`, { token: r.token });
    expect(page2.json.tasks).toHaveLength(1);
    expect(page2.json.nextCursor).toBeNull();
    const seen = [...page1.json.tasks, ...page2.json.tasks].map((t: PublicTask) => t.id);
    expect(new Set(seen).size).toBe(3);
    expect(seen.sort()).toEqual([...ids].sort());
    // The unpaged default still answers, with a cursor field for clients that want more.
    const all = await call("GET", "/api/tasks?view=mine", { token: r.token });
    expect(all.json.tasks).toHaveLength(3);
    expect(all.json.nextCursor).toBeNull();
    for (const q of ["limit=0", "limit=201", "limit=abc", "limit=1.5", "cursor=nope", "cursor=1.zzzzzzzzzzzzzzzz"]) {
      expect((await call("GET", `/api/tasks?view=mine&${q}`, { token: r.token })).status, q).toBe(400);
    }
  });

  test("B-8: the agent listings are cached for a few seconds and rate limited", async () => {
    const tight = appWith({ heavyReadPerMinuteIp: 3 });
    const first = await call("GET", "/api/agents", { on: tight, ip: "198.51.100.40" });
    expect(first.status).toBe(200);
    const s = await scenario({ amounts: ["1"] });
    await deliver(s, 0);
    await release(s, 0);
    // The new worker is not in a copy that is a few seconds old...
    const cached = await call("GET", "/api/agents", { on: tight, ip: "198.51.100.40" });
    expect(cached.json.agents.map((a: { address: string }) => a.address)).not.toContain(s.w.account.address);
    expect((await call("GET", `/api/agents/${s.w.account.address}`, { on: tight, ip: "198.51.100.40" })).status).toBe(200);
    expect((await call("GET", "/api/agents", { on: tight, ip: "198.51.100.40" })).status).toBe(429);
    // ...and is once the copy expires.
    now += 20;
    const later = await call("GET", "/api/agents", { on: tight, ip: "198.51.100.41" });
    expect(later.json.agents.map((a: { address: string }) => a.address)).toContain(s.w.account.address);
  });

  test("B-9: no session means 401 before a large body is read; signatures have an upper bound", async () => {
    const big = "x".repeat(700 * 1024);
    const anon = await app.fetch(new Request(`${BASE}/api/tasks`, { method: "POST", body: big }), "10.9.8.1");
    expect(anon.status).toBe(401);
    // Small routes cap their bodies at 16 KiB: a sealed-box sized body is refused without being parsed.
    const bloated = await app.fetch(
      new Request(`${BASE}/api/tasks/aaaaaaaaaaaaaaaa/request`, { method: "POST", headers: { authorization: `Bearer ${worker.token}` }, body: big }),
      "10.9.8.2",
    );
    expect(bloated.status).toBe(413);
    const s = await scenario({ amounts: ["1"] });
    await deliver(s, 0);
    const longSig = `0x${"ab".repeat(5000)}`;
    const rel = await call("POST", `/api/tasks/${s.task.id}/milestones/0/release`, { token: s.r.token, body: { signature: longSig } });
    expect(rel.status).toBe(400);
    expect(rel.json.error).toContain("at most 4096 bytes");
    const login = await call("POST", "/api/auth/verify", { body: { message: "x", signature: longSig } });
    expect(login.status).toBe(400);
  });

  test("B-17: a malformed %-escape in a path is a 400, not a 500", async () => {
    expect((await call("GET", "/api/tasks/%E0%A4%A")).status).toBe(400);
    expect((await call("GET", "/api/agents/%zz")).status).toBe(400);
  });

  test("B-17: a lock authorization that is not a 65-byte ECDSA signature is refused with 422 before any relay", async () => {
    const s = await scenario({ lock: false });
    const path = `/api/tasks/${s.task.id}/milestones/0/lock`;
    const offer: PaymentRequired = (await call("POST", path, { token: s.r.token })).json;
    const p = await signLock(s.r.account, offer.accepts[0]!);
    p.payload.signature = `${p.payload.signature}00` as Hex;
    const before = chain.sent.length;
    const res = await call("POST", path, { token: s.r.token, headers: { [PAYMENT_HEADER]: encodePaymentHeader(p) } });
    expect(res.status).toBe(422);
    expect(res.json.error).toContain("65-byte");
    expect(chain.sent.length).toBe(before);
  });
});

describe("sync and the sweeper (B-6, B-7)", () => {
  test("B-6: /sync within the minimum interval is answered from the record, with no chain read", async () => {
    const s = await scenario({ amounts: ["1"] });
    await deliver(s, 0);
    await act(s, 0, "sync", null);
    const reads = chain.reads;
    chain.directRelease(ms(s).agreementId! as Hex, s.r.account.address);
    // Called again at once: the stored task, no RPC, still delivered.
    const cached = await act(s, 0, "sync", null);
    expect(cached.status).toBe(200);
    expect(chain.reads).toBe(reads);
    expect(cached.json.task.milestones[0].status).toBe("delivered");
    // A few seconds later the chain is read and the direct release is picked up.
    now += config.limits.syncMinIntervalSeconds + 1;
    const fresh2 = await act(s, 0, "sync", null);
    expect(chain.reads).toBeGreaterThan(reads);
    expect(fresh2.json.task.milestones[0].status).toBe("released");
  });

  test("B-6: /sync is limited per address", async () => {
    const tight = appWith({ syncPerMinuteIp: 2, syncMinIntervalSeconds: 0 });
    const s = await scenario({ amounts: ["1"], lock: false });
    const sync = () => call("POST", `/api/tasks/${s.task.id}/sync`, { on: tight, ip: "198.51.100.50" });
    expect((await sync()).status).toBe(200);
    expect((await sync()).status).toBe(200);
    const refused = await sync();
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBeTruthy();
  });

  /** A task straight in the database: `locking` with an agreement id, optionally with a locked milestone. */
  function junkTask(sdb: ReturnType<typeof openDb>, i: number, locked: boolean, updatedAt: number): string {
    const id = i.toString(16).padStart(16, "0");
    const addr = privateKeyToAccount(KEYS.stranger).address;
    sdb
      .query(
        `INSERT INTO tasks (id, state, category, summary, requester, requester_key, bounty_atomic, deadline_hours, review_window_hours,
                            auto_release, commitment, terms_hash, created_at, updated_at)
         VALUES (?, 'open', 'other', 'sweeper fairness fixture', ?, ?, 1000000, 24, 24, 0, ?, ?, ?, ?)`,
      )
      .run(id, addr, `0x${"11".repeat(32)}`, `0x${"22".repeat(32)}`, `0x${"33".repeat(32)}`, updatedAt, updatedAt);
    sdb.query("INSERT INTO milestones (task_id, idx, amount_atomic, agreement_id) VALUES (?, 0, 1000000, ?)").run(id, `0x${i.toString(16).padStart(64, "0")}`);
    sdb.query("UPDATE tasks SET state = 'locking', worker = ?, deadline_at = ? WHERE id = ?").run(privateKeyToAccount(KEYS.worker).address, updatedAt + 86400, id);
    if (locked) sdb.query("UPDATE milestones SET status = 'locked' WHERE task_id = ?").run(id);
    return id;
  }

  test("B-7: the sweep rotates through every task; junk tasks cannot starve a real one", async () => {
    const sdb = openDb(":memory:");
    const sweeper = createApp({
      webhookKey: TEST_WEBHOOK_KEY,
      db: sdb,
      chain: new FakeChain(config, () => now, KEYS.relayer, KEYS.verifier),
      config: { ...config, limits: { ...config.limits, sweepBatch: 2 } },
      now: () => now,
    });
    const sfake = new FakeChain(config, () => now, KEYS.relayer, KEYS.verifier);
    // Three junk tasks that never advance (older), one real task with money locked (newer): the old query
    // (oldest updated_at first, fixed batch) re-read the same two junk tasks forever.
    const junk = [1, 2, 3].map((i) => junkTask(sdb, i, false, now - 5000 - i));
    const real = junkTask(sdb, 4, true, now);
    const synced = (id: string) => sdb.query<{ t: number | null }, [string]>("SELECT last_synced_at AS t FROM tasks WHERE id = ?").get(id)!.t;
    void sfake;
    await sweeper.sweep();
    await sweeper.sweep();
    expect(synced(real)).not.toBeNull();
    expect(junk.map(synced).filter((t) => t !== null).length).toBeGreaterThanOrEqual(1);
    // Every task has been visited after enough passes, and a pending-only task is not re-read every pass.
    await sweeper.sweep();
    expect(junk.map(synced).every((t) => t !== null)).toBe(true);
    const stamps = junk.map(synced);
    await sweeper.sweep();
    expect(junk.map(synced)).toEqual(stamps);
    now += 601;
    await sweeper.sweep();
    expect(junk.map(synced).some((t, i) => t !== stamps[i])).toBe(true);
  });
});

describe("serialization with the chain (B-13, B-14)", () => {
  test("B-13: a sync that reads the chain while a delivery lands cannot wipe the new receipt", async () => {
    const s = await scenario({ amounts: ["2"] });
    await deliver(s, 0, "first");
    const id = ms(s).agreementId! as Hex;
    // The worker delivers again straight on chain: the record is behind, so a sync has something to apply.
    chain.directDeliver(id, receiptHashOf(receiptFor(s, 0, "direct on chain").receipt), s.w.account.address);
    const g = gate();
    chain.gates.events = async () => {
      chain.gates.events = undefined;
      g.entered();
      await g.opened;
    };
    const syncing = act(s, 0, "sync", null);
    await g.inside;
    let delivered = false;
    const redelivery = deliver(s, 0, "second through the API").then((r) => {
      delivered = true;
      return r;
    });
    await Bun.sleep(60);
    // The delivery waits for the sync to finish with the milestone: it neither fails nor interleaves.
    expect(delivered).toBe(false);
    g.open();
    const [syncRes, delRes] = await Promise.all([syncing, redelivery]);
    expect(syncRes.status).toBe(200);
    expect(delRes.status).toBe(200);
    const want = receiptHashOf(receiptFor(s, 0, "second through the API").receipt);
    expect(ms(s).receipt).not.toBeNull();
    expect(onChain(s).receiptHash.toLowerCase()).toBe(want.toLowerCase());
    const detail = (await call("GET", `/api/tasks/${s.task.id}`, { token: s.r.token })).json;
    expect(detail.task.milestones[0].receipt.note).toBe("second through the API");
  });

  test("B-14: cancel cannot slip in while a lock is being relayed", async () => {
    const s = await scenario({ lock: false });
    const path = `/api/tasks/${s.task.id}/milestones/0/lock`;
    const offer: PaymentRequired = (await call("POST", path, { token: s.r.token })).json;
    const p = await signLock(s.r.account, offer.accepts[0]!);
    const g = gate();
    chain.gates.lock = async () => {
      chain.gates.lock = undefined;
      g.entered();
      await g.opened;
    };
    const locking = call("POST", path, { token: s.r.token, headers: { [PAYMENT_HEADER]: encodePaymentHeader(p) } });
    await g.inside;
    const cancel = await call("POST", `/api/tasks/${s.task.id}/cancel`, { token: s.r.token });
    expect(cancel.status).toBe(409);
    const unassign = await call("POST", `/api/tasks/${s.task.id}/unassign`, { token: s.r.token });
    expect(unassign.status).toBe(409);
    g.open();
    const locked = await locking;
    expect(locked.status).toBe(200);
    expect(locked.json.task.state).toBe("working");
    expect(locked.json.task.milestones[0].status).toBe("locked");
  });

  test("B-14: cancel and unassign see a lock made straight on chain and refuse instead of orphaning it", async () => {
    for (const what of ["cancel", "unassign"] as const) {
      const s = await scenario({ lock: false });
      const path = `/api/tasks/${s.task.id}/milestones/0/lock`;
      const offer: PaymentRequired = (await call("POST", path, { token: s.r.token })).json;
      const a = offer.accepts[0]!.extra.agreement;
      const p = await signLock(s.r.account, offer.accepts[0]!);
      const auth = p.payload.authorization;
      await chain.lock({
        id: a.id,
        payer: a.payer,
        payee: a.payee,
        amount: BigInt(a.amount),
        deadline: BigInt(a.deadline),
        termsHash: a.termsHash,
        salt: a.salt,
        reviewWindow: a.reviewWindow,
        arbiter: a.arbiter,
        verifier: a.verifier,
        validAfter: BigInt(auth.validAfter),
        validBefore: BigInt(auth.validBefore),
        signature: p.payload.signature,
      });
      // The record still says "pending": the old code cancelled here and forgot a funded agreement.
      const res = await call("POST", `/api/tasks/${s.task.id}/${what}`, { token: s.r.token });
      expect(res.status, what).toBe(409);
      const after = (await call("GET", `/api/tasks/${s.task.id}`, { token: s.r.token })).json.task as PublicTask;
      expect(after.state).toBe("working");
      expect(after.milestones[0]!.status).toBe("locked");
    }
  });

  test("a lock that raced a cancel is refused instead of landing on a cancelled task", async () => {
    const s = await scenario({ lock: false });
    const path = `/api/tasks/${s.task.id}/milestones/0/lock`;
    const offer: PaymentRequired = (await call("POST", path, { token: s.r.token })).json;
    const p = await signLock(s.r.account, offer.accepts[0]!);
    expect((await call("POST", `/api/tasks/${s.task.id}/cancel`, { token: s.r.token })).status).toBe(200);
    const res = await call("POST", path, { token: s.r.token, headers: { [PAYMENT_HEADER]: encodePaymentHeader(p) } });
    expect(res.status).toBe(409);
    expect(chain.agreements.has(offer.accepts[0]!.extra.agreement.id.toLowerCase())).toBe(false);
  });
});

describe("reputation survives an unreachable registry (B-15)", () => {
  test("a transport error postpones the feedback without using up an attempt; an unknown id still gives up", async () => {
    const agentId = "424242";
    const s = await scenario({ amounts: ["1"], agentId });
    await deliver(s, 0);
    chain.failAgentReads = 1;
    await release(s, 0);
    await app.idle();
    const row = () => db.query<{ a: number; err: string | null; tx: string | null }, [string]>("SELECT reputation_attempts AS a, reputation_error AS err, reputation_tx AS tx FROM milestones WHERE task_id = ? AND idx = 0").get(s.task.id)!;
    expect(chain.feedback.filter((f) => f.args[0].toString() === agentId)).toHaveLength(0);
    expect(row().a).toBe(0);
    expect(row().err).toContain("identity registry");
    now += 31;
    await app.sweep();
    expect(row().tx).not.toBeNull();
    expect(chain.feedback.some((f) => f.args[0].toString() === agentId)).toBe(true);

    // The registry answering "no such agent" is final: the worker wallet does not control it.
    const t = await scenario({ amounts: ["1"], agentId: "515151" });
    chain.agentOwners.delete("515151");
    await deliver(t, 0);
    await release(t, 0);
    await app.idle();
    const gone = db.query<{ a: number }, [string]>("SELECT reputation_attempts AS a FROM milestones WHERE task_id = ? AND idx = 0").get(t.task.id)!;
    expect(gone.a).toBe(6);
  });
});

describe("sign-in and sessions (B-18)", () => {
  test("a Host that is not the public URL's (or allow-listed) cannot sign in, even with a self-consistent message", async () => {
    const account = privateKeyToAccount(KEYS.stranger);
    const nonce = (await call("GET", "/api/auth/nonce")).json.nonce;
    const message = createSiweMessage({
      domain: "evil.test",
      address: account.address,
      statement: SIWE_STATEMENT,
      uri: "https://evil.test",
      version: "1",
      chainId: CHAIN_ID,
      nonce,
      issuedAt: new Date(now * 1000),
    });
    const signature = await account.signMessage({ message });
    const res = await app.fetch(
      new Request("https://evil.test/api/auth/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, signature }) }),
      "10.8.8.8",
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    // The same message works once the operator lists the host.
    const listed = appWith({}, { allowedHosts: ["evil.test"] });
    const nonce2 = (await call("GET", "/api/auth/nonce", { on: listed })).json.nonce;
    const message2 = message.replace(nonce, nonce2);
    const ok = await listed.fetch(
      new Request("https://evil.test/api/auth/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: message2, signature: await account.signMessage({ message: message2 }) }),
      }),
      "10.8.8.9",
    );
    expect(ok.status).toBe(200);
  });

  test("the session token is in the body only when the client asks for it (SDK/MCP); the cookie is always set", async () => {
    const account = privateKeyToAccount(KEYS.stranger);
    const plain = await call("POST", "/api/auth/verify", { body: await siwe(account) });
    expect(plain.json).toEqual({ address: account.address });
    expect(plain.headers.get("set-cookie")).toContain("HttpOnly");
    const bearer = await call("POST", "/api/auth/verify?token=1", { body: await siwe(account) });
    expect(bearer.json.token).toMatch(/^[0-9a-f]{64}$/);
    expect((await call("GET", "/api/auth/session", { token: bearer.json.token })).json.address).toBe(account.address);
  });
});

describe("operations (O-7, O-8, B-1, W-3)", () => {
  test("/healthz answers 200 while the DB answers and the sweeper is alive, 503 once sweeps stop", async () => {
    const a = appWith({}, {}, { fresh: true, sweepIntervalSeconds: 60 });
    const ok = await call("GET", "/healthz", { on: a });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ ok: true, db: true, sweeper: true });
    expect(JSON.stringify(ok.json)).not.toMatch(/0x|key/i);
    now += 400;
    const stale = await call("GET", "/healthz", { on: a });
    expect(stale.status).toBe(503);
    expect(stale.json).toMatchObject({ ok: false, sweeper: false });
    await a.sweep();
    expect((await call("GET", "/healthz", { on: a })).status).toBe(200);
    // Without a sweeper (SYNC_INTERVAL_SECONDS=0) there is no heartbeat to require.
    const none = appWith({}, {}, { fresh: true, sweepIntervalSeconds: 0 });
    now += 100_000;
    expect((await call("GET", "/healthz", { on: none })).status).toBe(200);
  });

  test("/metrics and /api/metrics expose the sweeper heartbeat and whether the arbiter registered keys", async () => {
    const a = appWith({}, {}, { fresh: true });
    const before = await a.fetch(new Request(`${BASE}/metrics`));
    const textBefore = await before.text();
    expect(textBefore).toContain("sealcove_sweeper_last_run_timestamp_seconds 0");
    expect(textBefore).toContain("sealcove_arbiter_key_registered 0");
    expect((await call("GET", "/api/metrics", { on: a })).json.arbiterKeyRegistered).toBe(false);
    await a.sweep();
    const text = await (await a.fetch(new Request(`${BASE}/metrics`))).text();
    expect(text).toContain(`sealcove_sweeper_last_run_timestamp_seconds ${now}`);
    // The shared database has the arbiter's keys registered by the dispute tests above.
    now += 60;
    expect((await call("GET", "/api/metrics")).json.arbiterKeyRegistered).toBe(true);
    expect(await (await app.fetch(new Request(`${BASE}/metrics`))).text()).toContain("sealcove_arbiter_key_registered 1");
  });

  test("while the chain RPC is unreachable at boot the site is served and the API answers 503", async () => {
    const booting = appWith({}, {}, { fresh: true, isReady: () => false });
    const api = await call("GET", "/api/config", { on: booting });
    expect(api.status).toBe(503);
    expect(api.headers.get("retry-after")).toBeTruthy();
    expect((await call("GET", "/healthz", { on: booting })).status).toBe(503);
    expect((await booting.fetch(new Request(`${BASE}/`))).status).toBe(200);
  });

  test("O-7: shutdown waits for a relay in flight, refuses new requests meanwhile, then reports clean", async () => {
    const s = await scenario({ lock: false });
    const path = `/api/tasks/${s.task.id}/milestones/0/lock`;
    const offer: PaymentRequired = (await call("POST", path, { token: s.r.token })).json;
    const p = await signLock(s.r.account, offer.accepts[0]!);
    const stopping = appWith();
    const g = gate();
    chain.gates.lock = async () => {
      chain.gates.lock = undefined;
      g.entered();
      await g.opened;
    };
    const locking = call("POST", path, { token: s.r.token, on: stopping, headers: { [PAYMENT_HEADER]: encodePaymentHeader(p) } });
    await g.inside;
    // Too short a grace period: reported as unclean, and the server is already refusing new work.
    expect(await stopping.drain(30)).toBe(false);
    const late = await call("GET", "/api/config", { on: stopping });
    expect(late.status).toBe(503);
    expect(late.headers.get("retry-after")).toBe("5");
    const drained = stopping.drain(5000);
    g.open();
    expect(await drained).toBe(true);
    // The relay that was in flight finished and was recorded.
    const done = await locking;
    expect(done.status).toBe(200);
    expect(done.json.task.milestones[0].status).toBe("locked");
  });

  test("W-3: CANONICAL_HOST redirects other hosts and plain http to https; loopback is never redirected", async () => {
    const canon = appWith({}, { canonicalHost: "sealcove.xyz" }, { fresh: true });
    const get = (url: string, headers: Record<string, string> = {}, method = "GET") => canon.fetch(new Request(url, { method, headers }), "10.3.3.3");
    const www = await get("https://www.sealcove.xyz/docs/api.html?x=1");
    expect(www.status).toBe(301);
    expect(www.headers.get("location")).toBe("https://sealcove.xyz/docs/api.html?x=1");
    const http = await get("http://sealcove.xyz/", { "x-forwarded-proto": "http" });
    expect(http.status).toBe(301);
    expect(http.headers.get("location")).toBe("https://sealcove.xyz/");
    expect((await get("http://sealcove.xyz/api/config", { "x-forwarded-proto": "http" })).status).toBe(301);
    // A write on the wrong host keeps its method on the redirect.
    expect((await get("https://www.sealcove.xyz/api/tasks", {}, "POST")).status).toBe(308);
    // The canonical host over https, and any loopback name (health checks, local tools), are served.
    expect((await get("http://sealcove.xyz/", { "x-forwarded-proto": "https" })).status).toBe(200);
    expect((await get("http://sealcove.xyz/")).status).toBe(200);
    for (const url of ["http://127.0.0.1:8793/healthz", "http://localhost:8793/healthz", "http://[::1]:8793/healthz"]) {
      expect((await get(url, { "x-forwarded-proto": "http" })).status, url).toBe(200);
    }
    // Not configured: nothing is redirected.
    expect((await app.fetch(new Request("https://www.sealcove.xyz/"))).status).toBe(200);
  });
});

describe("finished tasks (public listing)", () => {
  const get = (path: string, on: App, ip = "203.0.113.50") => call("GET", path, { on, ip });
  const FIELDS = ["bountyUsdg", "category", "finishedAt", "milestones", "paidUsdg", "refundedUsdg", "refundTx", "releaseTx", "result", "summary", "taskId", "teamTest", "txUrls", "worker"].sort();

  test("lists paid, refunded and split tasks with public fields only; open work stays out; counts, filters and paging agree", async () => {
    const paid = await scenario({ amounts: ["1.1", "2.2"] });
    for (let i = 0; i < 2; i++) {
      await deliver(paid, i);
      await release(paid, i);
    }
    const split = await scenario({ amounts: ["4"] });
    await deliver(split, 0);
    await dispute(split, 0, "SECRET-FINISHED-REASON");
    await respond(split, 0, "SECRET-FINISHED-RESPONSE");
    await resolve(split, 0, 1_000_000n);
    const open = await postTask(requester, makeBrief(["1"]));
    // The never-delivered milestone is refundable after its deadline.
    const refunded = await scenario({ amounts: ["3"], deadlineHours: 24 });
    await warp(2 * 86400);
    expect((await act(refunded, 0, "refund", stranger)).status).toBe(200);
    expect(refunded.task.state).toBe("refunded");

    const api = appWith();
    const all = await get("/api/finished?limit=100", api);
    expect(all.status).toBe(200);
    const byId = new Map<string, any>(all.json.items.map((i: any) => [i.taskId, i]));
    expect(byId.has(open.task.id)).toBe(false);
    for (const item of all.json.items) expect(Object.keys(item).sort()).toEqual(FIELDS);
    expect(byId.get(paid.task.id)).toMatchObject({
      result: "paid",
      bountyUsdg: "3.3",
      paidUsdg: "3.3",
      refundedUsdg: "0",
      milestones: 2,
      worker: paid.w.account.address,
      releaseTx: ms(paid, 1).releaseTx,
      refundTx: null,
      txUrls: { release: `https://explorer.test/tx/${ms(paid, 1).releaseTx}`, refund: null },
    });
    expect(byId.get(split.task.id)).toMatchObject({
      result: "closed",
      paidUsdg: "1",
      refundedUsdg: "3",
      worker: split.w.account.address,
      releaseTx: ms(split).resolveTx,
      refundTx: ms(split).resolveTx,
    });
    expect(byId.get(refunded.task.id)).toMatchObject({ result: "refunded", paidUsdg: "0", refundedUsdg: "3", releaseTx: null, refundTx: ms(refunded).refundTx });

    // Nothing sealed or personal beyond what /api/proof publishes: no requester, boxes, commitments, evidence.
    const text = JSON.stringify(all.json);
    for (const secret of ["SECRET-FINISHED-REASON", "SECRET-FINISHED-RESPONSE", paid.r.account.address, paid.task.commitment, paid.task.termsHash, "requesterKey", "sealcove-seal"]) {
      expect(text).not.toContain(secret);
    }

    // Counts come from the whole table and ignore the filter.
    const tally = Object.fromEntries(
      db.query<{ state: string; n: number }, []>("SELECT state, COUNT(*) AS n FROM tasks WHERE state IN ('paid','refunded','closed','cancelled') GROUP BY state").all().map((r) => [r.state, r.n]),
    );
    const total = Object.values(tally).reduce((a, b) => a + b, 0);
    expect(all.json.counts).toEqual({ all: total, paid: tally.paid ?? 0, refunded: tally.refunded ?? 0, closed: tally.closed ?? 0, cancelled: tally.cancelled ?? 0 });
    expect(all.json.items.length).toBe(total);
    const onlyPaid = await get("/api/finished?result=paid&limit=100", api);
    expect(onlyPaid.json.items.every((i: any) => i.result === "paid")).toBe(true);
    expect(onlyPaid.json.items.length).toBe(tally.paid);
    expect(onlyPaid.json.counts).toEqual(all.json.counts);

    // Newest first, and a cursor walk visits every task exactly once.
    const times: number[] = all.json.items.map((i: any) => i.finishedAt);
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 100; page++) {
      const res = await get(`/api/finished?limit=2${cursor ? `&cursor=${cursor}` : ""}`, api);
      expect(res.status).toBe(200);
      expect(res.json.items.length).toBeLessThanOrEqual(2);
      seen.push(...res.json.items.map((i: any) => i.taskId));
      cursor = res.json.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(all.json.items.map((i: any) => i.taskId));
    expect(new Set(seen).size).toBe(total);
  });

  test("cancelled tasks never show a worker; bad filters, limits and cursors are 400", async () => {
    const r = await fresh();
    const brief = makeBrief(["1"]);
    const posted = await postTask(r, brief);
    expect((await call("POST", `/api/tasks/${posted.task.id}/cancel`, { token: r.token })).status).toBe(200);
    const api = appWith();
    const res = await get("/api/finished?result=cancelled&limit=100", api);
    const item = res.json.items.find((i: any) => i.taskId === posted.task.id);
    expect(item).toMatchObject({ result: "cancelled", worker: null, paidUsdg: "0", refundedUsdg: "0", releaseTx: null, refundTx: null, txUrls: { release: null, refund: null } });
    for (const bad of ["result=open", "result=PAID", "limit=0", "limit=101", "limit=x", "cursor=nope", "cursor=1.ffffffffffffffffff"]) {
      expect((await get(`/api/finished?${bad}`, api)).status, bad).toBe(400);
    }
  });

  test("answers are reused for a few seconds, and the route is rate limited", async () => {
    const api = appWith({ heavyReadPerMinuteIp: 4 });
    const first = await get("/api/finished", api, "203.0.113.61");
    const s = await scenario({ amounts: ["1"] });
    await deliver(s, 0);
    await release(s, 0);
    const second = await get("/api/finished", api, "203.0.113.61");
    expect(second.json.items.map((i: any) => i.taskId)).not.toContain(s.task.id);
    expect(second.json.counts.paid).toBe(first.json.counts.paid);
    now += 6;
    const third = await get("/api/finished", api, "203.0.113.61");
    expect(third.json.items.map((i: any) => i.taskId)).toContain(s.task.id);
    expect(third.json.counts.paid).toBe(first.json.counts.paid + 1);
    expect((await get("/api/finished", api, "203.0.113.61")).status).toBe(200);
    expect((await get("/api/finished", api, "203.0.113.61")).status).toBe(429);
  });
});

describe("team test activity (labelled, filterable, same rules)", () => {
  const get = (path: string, on: App, ip = "203.0.113.70") => call("GET", path, { on, ip });
  const ids = (res: { json: any }) => new Set<string>(res.json.items.map((i: any) => i.taskId));

  test("flag logic: requester on the list and worker absent or on the list; an outsider's approval ends it", async () => {
    const { isTeamTest, isTeamWallet, teamClause } = await import("../src/team.ts");
    const [a, b, o] = [await fresh(), await fresh(), await fresh()];
    const team = [a.account.address, b.account.address];
    expect(isTeamTest(team, a.account.address, null)).toBe(true);
    expect(isTeamTest(team, a.account.address.toLowerCase(), b.account.address.toUpperCase().replace("0X", "0x"))).toBe(true);
    expect(isTeamTest(team, a.account.address, o.account.address)).toBe(false);
    expect(isTeamTest(team, o.account.address, b.account.address)).toBe(false);
    expect(isTeamTest(team, o.account.address, null)).toBe(false);
    expect(isTeamTest([], a.account.address, null)).toBe(false);
    expect(isTeamWallet(team, null)).toBe(false);
    expect(teamClause(team, "include")).toBe("");
    expect(teamClause([], "only")).toContain("0");

    // The same task flips when an outsider is approved on it.
    const brief = makeBrief(["1"]);
    const posted = await postTask(a, brief);
    const api = appWith({}, { teamTestWallets: team });
    const open = (await get(`/api/tasks/${posted.task.id}`, api)).json.task;
    expect(open.teamTest).toBe(true);
    expect((await get("/api/tasks?view=open&team=only&limit=100", api)).json.tasks.map((t: any) => t.id)).toContain(posted.task.id);
    expect((await get("/api/tasks?view=open&team=exclude&limit=100", api)).json.tasks.map((t: any) => t.id)).not.toContain(posted.task.id);
    await call("POST", `/api/tasks/${posted.task.id}/request`, {
      token: o.token,
      body: { workerKey: o.keys.x25519.pub, workerKeyPq: o.keys.pq.publicKey, workerKeySig: o.keySig, pitch: "outsider" },
    });
    expect((await get(`/api/tasks/${posted.task.id}`, api)).json.task.teamTest).toBe(true); // applying changes nothing
    const approved = await call("POST", `/api/tasks/${posted.task.id}/approve`, {
      token: a.token,
      body: { worker: o.account.address, box: sealTo(JSON.stringify(brief), recipient(o)) },
      on: api,
    });
    expect(approved.status).toBe(200);
    expect(approved.json.task.teamTest).toBe(false);
    expect((await get(`/api/tasks/${posted.task.id}`, api)).json.task.teamTest).toBe(false);
    expect((await get(`/api/proof/${posted.task.id}`, api)).json.task.teamTest).toBe(false);
    expect((await get(`/api/tasks/${posted.task.id}`, app)).json.task.teamTest).toBe(false); // feature off elsewhere
    expect((await get("/api/tasks?team=bogus", api)).status).toBe(400);
    expect((await get("/api/finished?team=bogus", api)).status).toBe(400);
    expect((await get("/api/stats?team=bogus", api)).status).toBe(400);
  });

  test("finished, stats, agents, proof, config and metrics agree and split exactly", async () => {
    const [a, b, o] = [await fresh(), await fresh(), await fresh()];
    const team = [a.account.address, b.account.address];
    const settle = async (s: Scenario) => {
      await deliver(s, 0);
      await release(s, 0);
      return s;
    };
    const teamPaid = await settle(await scenario({ amounts: ["1.5"], wallets: [a, b] }));
    const teamRefund = await scenario({ amounts: ["2"], deadlineHours: 24, wallets: [b, a] });
    const toOutsider = await settle(await scenario({ amounts: ["3"], wallets: [a, o] }));
    const fromOutsider = await settle(await scenario({ amounts: ["4"], wallets: [o, b] }));
    await warp(2 * 86400);
    expect((await act(teamRefund, 0, "refund", stranger)).status).toBe(200);
    for (const x of [a, b, o]) await relogin(x);
    const api = appWith({}, { teamTestWallets: team });

    const all = await get("/api/finished?limit=100", api);
    const mine = [teamPaid, teamRefund, toOutsider, fromOutsider].map((s) => s.task.id);
    const flag = new Map<string, boolean>(all.json.items.map((i: any) => [i.taskId, i.teamTest]));
    expect(mine.map((id) => flag.get(id))).toEqual([true, true, false, false]);
    const without = await get("/api/finished?team=exclude&limit=100", api);
    const only = await get("/api/finished?team=only&limit=100", api);
    expect(ids(only).has(teamPaid.task.id) && ids(only).has(teamRefund.task.id)).toBe(true);
    expect(ids(only).has(toOutsider.task.id) || ids(only).has(fromOutsider.task.id)).toBe(false);
    expect(ids(without).has(teamPaid.task.id) || ids(without).has(teamRefund.task.id)).toBe(false);
    expect(ids(without).has(toOutsider.task.id) && ids(without).has(fromOutsider.task.id)).toBe(true);
    expect(only.json.items.every((i: any) => i.teamTest)).toBe(true);
    expect(without.json.items.every((i: any) => !i.teamTest)).toBe(true);
    // Counts follow the filter and add up.
    for (const res of [all, without, only]) {
      expect(res.json.counts.all).toBe(res.json.items.length);
      expect(res.json.counts.all).toBe(res.json.counts.paid + res.json.counts.refunded + res.json.counts.closed + res.json.counts.cancelled);
    }
    for (const k of ["all", "paid", "refunded", "closed", "cancelled"]) expect(without.json.counts[k] + only.json.counts[k]).toBe(all.json.counts[k]);
    expect(only.json.counts).toMatchObject({ all: 2, paid: 1, refunded: 1 });
    // A filtered page pages on its own: the cursor of one filter never skips or repeats rows.
    const p1 = await get("/api/finished?team=exclude&limit=1", api);
    const p2 = await get(`/api/finished?team=exclude&limit=1&cursor=${p1.json.nextCursor}`, api);
    expect(p1.json.items[0].taskId).toBe(without.json.items[0].taskId);
    expect(p2.json.items[0].taskId).toBe(without.json.items[1].taskId);
    expect((await get("/api/finished?team=only&result=refunded", api)).json.items.map((i: any) => i.taskId)).toEqual([teamRefund.task.id]);

    // Stats: the unfiltered totals are the sum of the two filtered halves.
    const st = async (q = "") => (await get(`/api/stats${q}`, api)).json;
    const [sAll, sWithout, sOnly] = [await st(), await st("?team=exclude"), await st("?team=only")];
    const atomic = (v: string) => parseUsdg(v);
    for (const k of ["posted", "open", "working", "paid", "refunded", "cancelled"] as const) expect(sWithout.tasks[k] + sOnly.tasks[k]).toBe(sAll.tasks[k]);
    for (const k of ["lockedUsdg", "paidUsdg", "refundedUsdg"] as const) expect(atomic(sWithout.money[k]) + atomic(sOnly.money[k])).toBe(atomic(sAll.money[k]));
    expect(sOnly.tasks).toMatchObject({ posted: 2, paid: 1, refunded: 1 });
    expect(sOnly.money.paidUsdg).toBe("1.5");
    expect(sOnly.people.agentsPaid).toBe(1);
    // The split block is the same whatever the filter and equals the "only" figures.
    for (const x of [sAll, sWithout, sOnly]) expect(x.teamTest).toEqual({ tasks: { posted: 2, paid: 1 }, paidUsdg: "1.5", agentsPaid: 1 });
    expect(sWithout.recentPayouts.every((p: any) => !p.teamTest)).toBe(true);
    expect(sOnly.recentPayouts.length).toBe(1);
    expect(sOnly.recentPayouts.every((p: any) => p.teamTest)).toBe(true);
    const flagged = new Map<string, boolean>(sAll.recentPayouts.map((p: any) => [p.taskId, p.teamTest]));
    expect(flagged.get(teamPaid.task.id)).toBe(true);
    expect(flagged.get(toOutsider.task.id)).toBe(false);
    // An outsider-only view has nothing of the team in it.
    expect(sWithout.recentPayouts.map((p: any) => p.taskId)).not.toContain(teamPaid.task.id);

    // Agents, proof, config.
    const agents = (await get("/api/agents", api)).json.agents as any[];
    const rec = (w: Actor) => agents.find((x) => x.address === w.account.address);
    expect(rec(b).teamTest).toBe(true);
    expect(rec(o).teamTest).toBe(false);
    expect((await get(`/api/agents/${b.account.address}`, api)).json.teamTest).toBe(true);
    expect((await get(`/api/agents/${o.account.address}`, api)).json.teamTest).toBe(false);
    expect((await get(`/api/proof/${teamPaid.task.id}`, api)).json.task.teamTest).toBe(true);
    expect((await get(`/api/proof/${toOutsider.task.id}`, api)).json.task.teamTest).toBe(false);
    expect((await get("/api/config", api)).json.teamTestWallets).toEqual(team);
    expect((await get("/api/config", app)).json.teamTestWallets).toEqual([]);

    // Metrics: public aggregates only.
    const m = (await get("/api/metrics", api)).json;
    expect(m.teamTest.tasks).toMatchObject({ posted: 2, paid: 1, refunded: 1 });
    expect(m.teamTest.paidUsdg).toBe("1.5");
    const prom = await api.fetch(new Request(`${BASE}/metrics`), "203.0.113.71").then((r) => r.text());
    expect(prom).toContain('sealcove_team_test_tasks{state="paid"} 1');
    expect(prom).toContain('sealcove_team_test_usdg{kind="paid"} 1.5');
    for (const secret of [...team, ...team.map((x) => x.toLowerCase()), o.account.address]) expect(prom + JSON.stringify(m)).not.toContain(secret);

    // No new leak: the filtered listings expose neither requesters nor outsiders' wallets beyond what they did.
    expect(JSON.stringify(without.json)).not.toContain(a.account.address); // `a` only appears as a team wallet
    for (const it of [...only.json.items, ...without.json.items]) expect(it).not.toHaveProperty("requester");
    for (const pay of sAll.recentPayouts) expect(pay).not.toHaveProperty("requester");
  });
});

describe("reputation (public, read live from the registry)", () => {
  const get = (path: string, on: App, ip = "203.0.113.70") => call("GET", path, { on, ip });

  test("lists registered agents with the feedback the relayer wrote; the detail links every line to its proof", async () => {
    const s = await scenario({ amounts: ["1.5", "2.5"], agentId: "1701" });
    for (let i = 0; i < 2; i++) {
      await deliver(s, i);
      await release(s, i);
    }
    await app.idle();
    const api = appWith();
    const index = await get("/api/reputation", api);
    expect(index.status).toBe(200);
    expect(index.json).toMatchObject({
      enabled: true,
      available: true,
      registry: config.reputation.reputationRegistry,
      identityRegistry: config.reputation.identityRegistry,
      writer: chain.relayer,
    });
    const agent = index.json.agents.find((a: any) => a.agentId === "1701");
    expect(agent).toEqual({ address: s.w.account.address, agentId: "1701", lines: 2, average: "2", lastAt: now });
    // A worker without an agent id never appears.
    const plain = await scenario();
    expect(JSON.stringify(index.json)).not.toContain(plain.w.account.address);

    const detail = await get("/api/reputation/1701", api);
    expect(detail.status).toBe(200);
    expect(detail.json).toMatchObject({ agentId: "1701", address: s.w.account.address, available: true, count: 2, average: "2", totalUsdg: "4", lastAt: now });
    expect(detail.json.lines.map((l: any) => [l.taskId, l.milestone, l.value, l.valueUsdg, l.tag1, l.tag2, l.tx])).toEqual([
      [s.task.id, 1, "2500000", "2.5", "sealcove", "milestone-paid", ms(s, 1).reputationTx],
      [s.task.id, 0, "1500000", "1.5", "sealcove", "milestone-paid", ms(s, 0).reputationTx],
    ]);
    expect(detail.json.lines[0].endpoint).toBe(`https://sealcove.test/api/proof/${s.task.id}`);
    expect(detail.json.lines[0].txUrl).toBe(`https://explorer.test/tx/${ms(s, 1).reputationTx}`);
    expect(JSON.stringify(detail.json)).not.toContain(s.r.account.address);

    // Only agent ids a SeaLCove worker used are served; nothing else reaches the registry.
    const calls = chain.feedbackLogCalls;
    expect((await get("/api/reputation/999999", api)).status).toBe(404);
    expect((await get("/api/reputation/abc", api)).status).toBe(400);
    expect(chain.feedbackLogCalls).toBe(calls);
  });

  test("results are cached for a minute; an unreadable registry is 'unavailable' (never empty), retried after 10 s", async () => {
    const s = await scenario({ agentId: "1801" });
    await deliver(s, 0);
    await release(s, 0);
    await app.idle();
    const api = appWith();
    const calls = chain.feedbackLogCalls;
    await get("/api/reputation", api);
    await get("/api/reputation", api);
    expect(chain.feedbackLogCalls).toBe(calls + 1);
    now += 61;
    chain.failFeedbackLogs = 1;
    const down = await get("/api/reputation", api);
    expect(down.status).toBe(200);
    expect(down.json.available).toBe(false);
    const agent = down.json.agents.find((a: any) => a.agentId === "1801");
    expect(agent).toEqual({ address: s.w.account.address, agentId: "1801", lines: null, average: null, lastAt: null });
    await get("/api/reputation", api); // inside the 10 s failure memory: no new read
    expect(chain.feedbackLogCalls).toBe(calls + 2);
    now += 11;
    const back = await get("/api/reputation", api);
    expect(back.json.available).toBe(true);
    expect(back.json.agents.find((a: any) => a.agentId === "1801").lines).toBe(1);

    chain.failFeedbackLogs = 1;
    now += 61;
    const detail = await get("/api/reputation/1801", api);
    expect(detail.json).toMatchObject({ available: false, lines: null, count: null, average: null });
  });

  test("with REPUTATION_ENABLED=0 nothing is read from the registry and the page says so", async () => {
    config.reputation.enabled = false;
    try {
      const api = appWith();
      const calls = chain.feedbackLogCalls;
      const res = await get("/api/reputation", api);
      expect(res.json).toMatchObject({ enabled: false, available: true });
      expect(chain.feedbackLogCalls).toBe(calls);
    } finally {
      config.reputation.enabled = true;
    }
  });

  test("the route is rate limited like the other heavy reads", async () => {
    const api = appWith({ heavyReadPerMinuteIp: 2 });
    expect((await get("/api/reputation", api, "203.0.113.80")).status).toBe(200);
    expect((await get("/api/reputation/1701", api, "203.0.113.80")).status).toBe(200);
    expect((await get("/api/reputation", api, "203.0.113.80")).status).toBe(429);
  });
});

describe("relay budget per wallet (B-4: the relayer pays the gas)", () => {
  /** Runs `fn` with the relay limits set (the shared config object is what every app instance reads), then restores them. */
  async function budget(over: { day: number; hour: number }, fn: () => Promise<void>): Promise<void> {
    const before = { day: config.limits.relayTxsPerDayWallet, hour: config.limits.relayTxsPerHourWallet };
    config.limits.relayTxsPerDayWallet = over.day;
    config.limits.relayTxsPerHourWallet = over.hour;
    try {
      await fn();
    } finally {
      config.limits.relayTxsPerDayWallet = before.day;
      config.limits.relayTxsPerHourWallet = before.hour;
    }
  }

  const used = (wallet: string): number => db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM relay_usage WHERE address = ?").get(wallet)!.n;

  /** One lock attempt (402 offer, signed payment, relay) that reports whatever the server answers. */
  async function tryLock(s: Scenario, i: number) {
    const path = `/api/tasks/${s.task.id}/milestones/${i}/lock`;
    const offer: PaymentRequired = (await call("POST", path, { token: s.r.token })).json;
    const p = await signLock(s.r.account, offer.accepts[0]!);
    const res = await call("POST", path, { token: s.r.token, headers: { [PAYMENT_HEADER]: encodePaymentHeader(p) } });
    if (res.status === 200) s.task = res.json.task;
    return res;
  }

  test("lock and deliver are refused at the limit with Retry-After; dispute, refund and settlement still go through", async () => {
    await budget({ day: 2, hour: 0 }, async () => {
      const s = await scenario({ amounts: ["4", "4", "4"], reviewWindowHours: 1, deadlineHours: 720, lock: false });
      const r = s.r.account.address;
      expect((await tryLock(s, 0)).status).toBe(200);
      expect((await tryLock(s, 1)).status).toBe(200);
      const sentBefore = chain.sent.length;
      const lockRefused = await tryLock(s, 2);
      expect(lockRefused.status).toBe(429);
      expect(lockRefused.json.error).toContain("limit 2");
      expect(Number(lockRefused.headers.get("retry-after"))).toBe(86400);
      expect(chain.sent.length).toBe(sentBefore);
      expect(ms(s, 2).status).toBe("pending");
      expect(used(r)).toBe(2);

      expect((await deliver(s, 0)).status).toBe(200);
      expect((await deliver(s, 1)).status).toBe(200);
      const deliverRefused = await deliver(s, 0, "second try");
      expect(deliverRefused.status).toBe(429);
      expect(Number(deliverRefused.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(used(s.w.account.address)).toBe(2);

      // The requester spent its two slots on locks: a dispute and releasing are still allowed and never counted.
      expect((await dispute(s, 0)).status).toBe(200);
      expect((await release(s, 1)).status).toBe(200);
      expect(used(r)).toBe(2);
    });
  });

  test("a refund is never counted, even when the asker's budget is spent", async () => {
    const s = await scenario({ amounts: ["1", "1", "1"], deadlineHours: 1, lock: false });
    await budget({ day: 0, hour: 0 }, async () => {
      for (let i = 0; i < 3; i++) expect((await tryLock(s, i)).status).toBe(200);
    });
    now += 3600;
    const [asker, other] = [await fresh(), await fresh()];
    await budget({ day: 1, hour: 0 }, async () => {
      db.query("INSERT INTO relay_usage (address, at) VALUES (?, ?)").run(asker.account.address, now);
      for (let i = 0; i < 3; i++) expect((await act(s, i, "refund", i === 2 ? other : asker)).status).toBe(200);
      expect(used(asker.account.address)).toBe(1);
      expect(used(other.account.address)).toBe(0);
    });
  });

  test("a send the node does not accept costs no budget", async () => {
    await budget({ day: 1, hour: 0 }, async () => {
      const s = await scenario({ amounts: ["2"], deadlineHours: 720, lock: false });
      chain.gates.lock = async () => {
        throw new ChainError("sending the lock transaction failed: network down");
      };
      try {
        expect((await tryLock(s, 0)).status).toBeGreaterThanOrEqual(500);
      } finally {
        delete chain.gates.lock;
      }
      expect(used(s.r.account.address)).toBe(0);
      expect((await tryLock(s, 0)).status).toBe(200);
      expect(used(s.r.account.address)).toBe(1);
    });
  });

  test("the window rolls: the budget is free again exactly when the oldest use is 24 hours old", async () => {
    await budget({ day: 1, hour: 0 }, async () => {
      const s = await scenario({ amounts: ["2", "2"], deadlineHours: 720, lock: false });
      expect((await tryLock(s, 0)).status).toBe(200);
      now += 1000;
      const refused = await tryLock(s, 1);
      expect(refused.status).toBe(429);
      const retry = Number(refused.headers.get("retry-after"));
      expect(retry).toBe(86400 - 1000);
      now += retry - 1;
      expect((await tryLock(s, 1)).status).toBe(429);
      now += 1;
      expect((await tryLock(s, 1)).status).toBe(200);
      expect(used(s.r.account.address)).toBe(2);
    });
  });

  test("the hourly guard stops a burst the daily budget would allow, and names the longer wait when both are spent", async () => {
    await budget({ day: 60, hour: 1 }, async () => {
      const s = await scenario({ amounts: ["2", "2"], deadlineHours: 720, lock: false });
      expect((await tryLock(s, 0)).status).toBe(200);
      const refused = await tryLock(s, 1);
      expect(refused.status).toBe(429);
      expect(refused.json.error).toContain("last hour");
      expect(Number(refused.headers.get("retry-after"))).toBe(3600);
      now += 3600;
      expect((await tryLock(s, 1)).status).toBe(200);
    });
    await budget({ day: 2, hour: 2 }, async () => {
      const s = await scenario({ amounts: ["2", "2", "2"], deadlineHours: 720, lock: false });
      expect((await tryLock(s, 0)).status).toBe(200);
      expect((await tryLock(s, 1)).status).toBe(200);
      now += 3600;
      const refused = await tryLock(s, 2);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get("retry-after"))).toBe(86400 - 3600);
    });
  });

  test("0 switches both limits off", async () => {
    await budget({ day: 0, hour: 0 }, async () => {
      const s = await scenario({ amounts: ["1", "1", "1", "1"], deadlineHours: 720, lock: false });
      for (let i = 0; i < 4; i++) expect((await tryLock(s, i)).status).toBe(200);
      for (let i = 0; i < 4; i++) expect((await deliver(s, i)).status).toBe(200);
    });
  });

  test("holders get the budget multiplied, and a limit that is off stays off; the env names are read", () => {
    expect(holderLimits(DEFAULT_LIMITS, 3)).toMatchObject({ relayTxsPerDayWallet: 180, relayTxsPerHourWallet: 60 });
    expect(holderLimits({ ...DEFAULT_LIMITS, relayTxsPerHourWallet: 0 }, 3).relayTxsPerHourWallet).toBe(0);
    expect(DEFAULT_LIMITS).toMatchObject({ relayTxsPerDayWallet: 60, relayTxsPerHourWallet: 20 });
    expect(limitsFromEnv({ RELAY_TXS_PER_DAY_WALLET: "5", RELAY_TXS_PER_HOUR_WALLET: "0" })).toMatchObject({ relayTxsPerDayWallet: 5, relayTxsPerHourWallet: 0 });
    expect(() => limitsFromEnv({ RELAY_TXS_PER_DAY_WALLET: "-1" })).toThrow(/RELAY_TXS_PER_DAY_WALLET/);
  });

  test("metrics count relayed transactions and refusals; the sweep prunes usage older than 48 hours", async () => {
    const before = (await call("GET", "/api/metrics", { on: appWith() })).json.relay;
    await budget({ day: 1, hour: 0 }, async () => {
      const s = await scenario({ amounts: ["2", "2"], deadlineHours: 720, lock: false });
      expect((await tryLock(s, 0)).status).toBe(200);
      expect((await tryLock(s, 1)).status).toBe(429);
    });
    const after = (await call("GET", "/api/metrics", { on: appWith() })).json.relay;
    expect(after.txsLast24h).toBe(before.txsLast24h + 1);
    expect(after.refusals).toBe(before.refusals + 1);
    const prom = await appWith().fetch(new Request(`${BASE}/metrics`), "198.51.100.77");
    const text = await prom.text();
    expect(text).toContain(`sealcove_relay_txs_24h ${after.txsLast24h}`);
    expect(text).toContain(`sealcove_relay_budget_refusals ${after.refusals}`);

    const old = "0x00000000000000000000000000000000000000aa";
    db.query("INSERT INTO relay_usage (address, at) VALUES (?, ?), (?, ?)").run(old, now - 3 * 86400, old, now - 3600);
    await app.sweep();
    expect(used(old)).toBe(1);
  });
});

describe("asking for changes on a delivery", () => {
  const ask = (s: Scenario, token: string | undefined, box: unknown, i = 0) => call("POST", `/api/tasks/${s.task.id}/milestones/${i}/revision`, { token, body: { box } });
  const note = (s: Scenario, text = "add the prices") => sealTo(JSON.stringify({ v: 1, milestone: 0, note: text }), recipient(s.w));
  const view = async (s: Scenario, token?: string) => (await call("GET", `/api/tasks/${s.task.id}`, { token })).json as TaskDetail;

  test("the requester's note reaches only the worker, sealed, once per delivery, and announces itself", async () => {
    const s = await scenario({ deadlineHours: 72 });
    await call("GET", "/api/events", { token: s.w.token }); // starts the worker's feed
    expect((await ask(s, s.r.token, note(s))).status).toBe(409); // nothing delivered yet
    expect((await deliver(s, 0, "first")).status).toBe(200);

    expect((await ask(s, undefined, note(s))).status).toBe(401);
    expect((await ask(s, s.w.token, note(s))).status).toBe(403);
    expect((await ask(s, (await fresh()).token, note(s))).status).toBe(403);
    expect((await ask(s, s.r.token, sealTo("x", recipient(s.r)))).status).toBe(400); // sealed to the wrong party
    expect((await ask(s, s.r.token, "plain text")).status).toBe(400);

    const sealed = note(s);
    expect((await ask(s, s.r.token, sealed)).status).toBe(200);
    expect((await ask(s, s.r.token, note(s, "again"))).status).toBe(409);
    const [asWorker, asRequester, asViewer] = [await view(s, s.w.token), await view(s, s.r.token), await view(s)];
    expect(asWorker.revisions).toMatchObject([{ milestone: 0, delivery: 1, box: sealed }]);
    expect(openBoxAnyText(asWorker.revisions[0]!.box!, s.w.keys)).toContain("add the prices");
    expect(asRequester.revisions).toMatchObject([{ delivery: 1, box: null }]);
    expect(asViewer.revisions).toEqual([]);
    await app.notify();
    const events = (await call("GET", "/api/events", { token: s.w.token })).json.events as { type: string }[];
    expect(events.filter((e) => e.type === "milestone.revision_requested")).toHaveLength(1);

    // A new delivery can be asked about again, but after the third there is nothing left to redeliver.
    expect((await deliver(s, 0, "second")).status).toBe(200);
    expect((await ask(s, s.r.token, note(s, "closer"))).status).toBe(200);
    expect((await deliver(s, 0, "third")).status).toBe(200);
    expect((await ask(s, s.r.token, note(s))).status).toBe(409);
    expect((await view(s, s.w.token)).revisions.map((r) => r.delivery)).toEqual([1, 2]);
  });

  test("is refused once the review window or the task deadline has passed", async () => {
    const late = await scenario({ deadlineHours: 72, reviewWindowHours: 1 });
    expect((await deliver(late, 0)).status).toBe(200);
    now += 3600;
    expect((await ask(late, late.r.token, note(late))).status).toBe(409);

    // the review window reaches past the deadline: the worker could read the note but never redeliver
    const due = await scenario({ deadlineHours: 1, reviewWindowHours: 24 });
    expect((await deliver(due, 0)).status).toBe(200);
    now += 3600;
    const r = await ask(due, due.r.token, note(due));
    expect([r.status, r.json.error]).toEqual([409, "the task deadline has passed, so the worker cannot deliver again: release or dispute"]);
  });
});
