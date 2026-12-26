import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { toHex, zeroAddress, type Address } from "viem";
import {
  CHAIN_ID,
  PAYMENT_HEADER,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  USDG,
  decodePaymentRequired,
  decodePaymentResponse,
  encodePaymentHeader,
  randomHex,
  transferAuthorizationTypedData,
  type Hex,
  type PaymentRequired,
  type PaymentRequirements,
  type ReceiveAuthorization,
} from "@sealcove/core";
import { powersOf, type ScanState } from "../../app/src/scan-model.ts";
import { createApp } from "../src/app.ts";
import type { ServerConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { DEFAULT_LIMITS } from "../src/limits.ts";
import type { ScanParts, SourceRecord } from "../src/scanner.ts";
import { FakeChain, TEST_WEBHOOK_KEY } from "./fake-chain.ts";

setDefaultTimeout(60_000);

const anvil = (i: number): Hex => toHex(mnemonicToAccount("test test test test test test test test test test test junk", { addressIndex: i }).getHdKey().privateKey!);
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
};

const TOKEN = "0x1111111111111111111111111111111111111111" as Address;
const LOGIC = "0x2222222222222222222222222222222222222222" as Address;
const fn = (name: string, stateMutability = "nonpayable", inputs: string[] = []) => ({ type: "function", name, stateMutability, inputs: inputs.map((type) => ({ type })) });
const record = (o: Partial<SourceRecord> = {}): SourceRecord => ({
  match: "exact",
  compiler: "0.8.28",
  contract: "src/Token.sol:Token",
  abi: [fn("owner", "view"), fn("mint", "nonpayable", ["address", "uint256"]), fn("transfer", "nonpayable", ["address", "uint256"])],
  sources: { "src/Token.sol": "contract Token {}" },
  settings: {},
  implementation: null,
  ...o,
});
const FINDINGS = { counts: { High: 1, Medium: 0, Low: 0, Informational: 2 }, findings: [{ check: "reentrancy", impact: "High" as const, confidence: "Medium", description: "in f()" }] };

function make(o: Partial<ScanParts> & { records?: Record<string, SourceRecord> } = {}) {
  let now = 1_800_000_000;
  const calls = { lookup: [] as Address[], analyze: 0 };
  const records = o.records ?? { [TOKEN]: record() };
  const parts: ScanParts = {
    lookup: async (a) => (calls.lookup.push(a), records[a] ?? null),
    analyze: o.analyze ?? (async () => (calls.analyze++, FINDINGS)),
    owner: o.owner ?? (async () => zeroAddress),
  };
  const app = createApp({ webhookKey: TEST_WEBHOOK_KEY, db: openDb(":memory:"), chain: new FakeChain(config, () => now, anvil(9), anvil(7)), config, now: () => now, scanParts: parts });
  const send = async (method: string, path: string, body?: unknown, ip = "10.0.0.1") => {
    const res = await app.fetch(new Request(`http://sealcove.test${path}`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined }), ip);
    return { status: res.status, body: (await res.json()) as ScanState & { error?: string } };
  };
  const scan = (address: unknown, ip?: string) => send("POST", "/api/scan", { address }, ip);
  /** Starts a scan and waits for it to finish. */
  const finish = async (address: Address) => {
    await scan(address);
    for (let i = 0; i < 200; i++) {
      const r = await send("GET", `/api/scan/${address}`);
      if (r.body.status !== "running") return r.body;
      // the fakes resolve at once: one turn of the event loop lets the queue move
      await new Promise(setImmediate);
    }
    throw new Error("scan did not finish");
  };
  return { scan, finish, send, calls, advance: (s: number) => (now += s) };
}

describe("paid scan over x402", () => {
  const PAY_TO = privateKeyToAccount(anvil(3)).address;
  const buyer = privateKeyToAccount(anvil(1));
  function shop(o: Partial<ScanParts> = {}) {
    const now = 1_800_000_000;
    const chain = new FakeChain(config, () => now, anvil(9), anvil(7));
    const parts: ScanParts = { lookup: async (a) => (a === TOKEN ? record() : null), analyze: async () => FINDINGS, owner: async () => zeroAddress, ...o };
    const app = createApp({ webhookKey: TEST_WEBHOOK_KEY, db: openDb(":memory:"), chain, config: { ...config, x402: { payTo: PAY_TO, scanPrice: 10_000n } }, now: () => now, scanParts: parts });
    const get = (address: string, payment?: string) =>
      app.fetch(new Request(`http://sealcove.test/api/x402/scan/${address}`, { headers: payment ? { [PAYMENT_HEADER]: payment } : {} }), "10.0.0.9");
    /** What a standard x402 client does with the 402: sign `TransferWithAuthorization` for the offer and echo it. */
    const pay = async (offer: PaymentRequirements<{ name: string; version: string }>, patch: Partial<ReceiveAuthorization> = {}, signer = buyer) => {
      const authorization = { from: signer.address, to: offer.payTo, value: offer.amount, validAfter: "0", validBefore: String(now + 300), nonce: randomHex(32), ...patch };
      const signature = await signer.signTypedData(transferAuthorizationTypedData(config.usdg, CHAIN_ID, authorization));
      return encodePaymentHeader({ x402Version: 2, accepted: offer, payload: { signature, authorization } });
    };
    const offer = async () => decodePaymentRequired((await get(TOKEN)).headers.get(PAYMENT_REQUIRED_HEADER)!);
    return { chain, get, pay, offer };
  }

  test("asks for payment, then charges once and returns the report", async () => {
    const s = shop();
    const first = await s.get(TOKEN);
    expect(first.status).toBe(402);
    const required = (await first.json()) as PaymentRequired<{ name: string; version: string }>;
    expect(required.resource.url).toBe(`${config.publicUrl}/api/x402/scan/${TOKEN}`);
    expect(required.accepts).toEqual([expect.objectContaining({ scheme: "exact", amount: "10000", payTo: PAY_TO, extra: { name: config.usdg.name, version: config.usdg.version } })]);

    const header = await s.pay(required.accepts[0]!);
    const paid = await s.get(TOKEN, header);
    expect(paid.status).toBe(200);
    expect(((await paid.json()) as ScanState).status).toBe("done");
    expect(decodePaymentResponse(paid.headers.get(PAYMENT_RESPONSE_HEADER)!)).toMatchObject({ success: true, payer: buyer.address });
    expect(s.chain.transfers.map((t) => [t.to, t.value])).toEqual([[PAY_TO, "10000"]]);

    // the same authorization again buys nothing
    expect((await s.get(TOKEN, header)).status).toBe(402);
    expect(s.chain.transfers).toHaveLength(1);
  });

  test("refuses a payment to another wallet, of another amount, unsigned by its payer or unfunded", async () => {
    const s = shop();
    const offer = (await s.offer()).accepts[0] as unknown as PaymentRequirements<{ name: string; version: string }>;
    const stranger = privateKeyToAccount(anvil(2));
    for (const header of [
      await s.pay(offer, { to: stranger.address }),
      await s.pay(offer, { value: "1" }),
      await s.pay(offer, { from: stranger.address }),
      await s.pay(offer, { validBefore: "1800000010" }),
    ]) {
      expect((await s.get(TOKEN, header)).status).toBe(402);
    }
    s.chain.broke.add(buyer.address.toLowerCase());
    expect((await s.get(TOKEN, await s.pay(offer))).status).toBe(402);
    expect(s.chain.transfers).toHaveLength(0);
  });

  test("does not charge for a scan that cannot be delivered", async () => {
    const s = shop({ analyze: async () => Promise.reject(new Error("the analyzer is not answering")) });
    const offer = (await s.offer()).accepts[0] as unknown as PaymentRequirements<{ name: string; version: string }>;
    expect((await s.get(TOKEN, await s.pay(offer))).status).toBe(503);
    expect((await s.get(LOGIC, await s.pay(offer))).status).toBe(422);
    expect(s.chain.transfers).toHaveLength(0);
  });
});

describe("contract scanner", () => {
  test("lists only state-changing functions worth asking who can call", () => {
    expect(powersOf([fn("mint", "nonpayable", ["address", "uint256"]), fn("setSellTax"), fn("withdrawAll"), fn("transfer"), fn("approve"), fn("burn"), fn("paused", "view"), fn("withdrawable", "view")])).toEqual(["mint(address,uint256)", "setSellTax()", "withdrawAll()"]);
  });

  test("reports owner, powers and findings, and serves the same result again without rescanning", async () => {
    const t = make();
    const state = await t.finish(TOKEN);
    expect(state).toMatchObject({ status: "done", report: { address: TOKEN, implementation: null, owner: zeroAddress, powers: ["mint(address,uint256)"], counts: FINDINGS.counts, findings: FINDINGS.findings, analyzerError: null } });
    expect((await t.scan(TOKEN.toUpperCase().replace("0X", "0x"))).body.status).toBe("done");
    expect(t.calls.analyze).toBe(1);
    t.advance(3601);
    expect((await t.send("GET", `/api/scan/${TOKEN}`)).status).toBe(404);
  });

  test("behind a proxy the implementation is scanned and the owner is read at the proxy", async () => {
    const asked: Address[] = [];
    const t = make({
      records: { [TOKEN]: record({ abi: [], implementation: LOGIC }), [LOGIC]: record({ contract: "src/Logic.sol:Logic" }) },
      owner: async (a) => (asked.push(a), LOGIC),
    });
    expect(await t.finish(TOKEN)).toMatchObject({ status: "done", report: { implementation: LOGIC, contract: "src/Logic.sol:Logic", owner: LOGIC } });
    expect(asked).toEqual([TOKEN]);
  });

  test("says what it could not do: unverified source, and an analyzer that fails", async () => {
    expect(await make({ records: {} }).finish(TOKEN)).toEqual({ status: "unverified", implementation: null });
    expect(await make({ records: { [TOKEN]: record({ implementation: LOGIC }) } }).finish(TOKEN)).toEqual({ status: "unverified", implementation: LOGIC });
    const broken = make({ analyze: async () => Promise.reject(new Error("the scan took too long")) });
    expect(await broken.finish(TOKEN)).toMatchObject({ status: "done", report: { counts: null, findings: [], analyzerError: "the scan took too long", powers: ["mint(address,uint256)"] } });
  });

  test("refuses junk, and limits new scans per address", async () => {
    const t = make();
    for (const bad of ["0x123", "", 5, undefined]) expect((await t.scan(bad)).status).toBe(400);
    expect(t.calls.lookup).toEqual([]);
    const address = (i: number) => `0x${(i + 16).toString(16).padStart(40, "0")}` as Address;
    for (let i = 0; i < 10; i++) expect((await t.finish(address(i))).status).toBe("unverified");
    expect((await t.scan(address(10))).status).toBe(429);
    // another visitor still gets one
    expect((await t.scan(address(10), "10.0.0.9")).status).toBe(200);
  });
});
