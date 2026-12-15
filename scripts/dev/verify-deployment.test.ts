// scripts/verify-deployment.ts: the pure parts (immutable masking, bytecode comparison) and the checks against a fake
// chain that behaves like escrow v2 (getters missing) and like v2.1. Run with: bun test scripts/dev/verify-deployment.test.ts
import { describe, expect, test } from "bun:test";
import { decodeFunctionData, encodeFunctionResult, zeroAddress, type Address, type Hex } from "viem";
import { CHAIN_ID, ESCROW_ABI, USDG, USDG_ABI, parseUsdg } from "@sealcove/core";
import {
  RpcRevert, compareBytecode, escrowDomainSeparator, exitCode, flattenRanges, httpRpc, immutableValues, maskImmutables,
  publishedDeployBlock, runChecks, type Config, type Result, type Rpc,
} from "../verify-deployment.ts";

const ESCROW = "0x7018bD7065b7aca10eeCbef1d09e119EdD3DC36b" as Address;
const ARBITER = "0xA6C3B189987529Ca52272a4C1a76aF19319E3022" as Address;
const VERIFIER = "0x7902Db0E94C2DD1E495acD1CCA96D9512F35b4C0" as Address;
const RELAYER = "0x1f078Fa9A9F6985919cF93847d783926A72e3Aba" as Address;
const OWNER_V21 = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;

const config: Config = {
  chainId: CHAIN_ID, escrow: ESCROW, usdg: { address: USDG.address as Address }, arbiter: ARBITER, verifier: VERIFIER, relayer: RELAYER,
  pilotCapUsdg: "50", arbiterTimeoutDays: 14,
};

describe("bytecode masking and comparison", () => {
  const word = (a: string) => a.padStart(64, "0");
  // 4 code bytes, one 32-byte immutable slot at offset 4, 4 code bytes, 3 bytes of CBOR metadata + its 2-byte length (0003)
  const code = (imm: string, body = "aabbccdd") => `0x${body}${word(imm)}11223344a1b2c30003`;
  const ranges = flattenRanges({ "1": [{ start: 4, length: 32 }] });

  test("masking zeroes exactly the slots and nothing else", () => {
    expect(maskImmutables(code("ab"), ranges)).toBe(code("0"));
    expect(() => maskImmutables("0xaabb", ranges)).toThrow(/outside/);
  });

  test("the values the constructor baked in can be read back", () => {
    expect(immutableValues(code("ab"), ranges)).toEqual([`0x${word("ab")}`]);
  });

  test("same code with different immutables is a match; a changed opcode is not", () => {
    expect(compareBytecode(code("01"), code("02"), ranges).status).toBe("match");
    const v = compareBytecode(code("01", "aabbccde"), code("01"), ranges);
    expect(v).toMatchObject({ status: "mismatch", differingBytes: 1, firstDifference: 3 });
  });

  test("a difference confined to the trailing compiler metadata is reported as such, not as a full match", () => {
    const other = code("01").replace("a1b2c3", "a1b2c4");
    expect(compareBytecode(code("01"), other, ranges)).toMatchObject({ status: "match-code-only", differingBytes: 1 });
    // a code difference plus a metadata difference is a mismatch
    expect(compareBytecode(code("01"), code("01", "aabbccde").replace("a1b2c3", "a1b2c4"), ranges).status).toBe("mismatch");
  });

  test("different lengths are a mismatch (a v2.1 artifact against the shorter v2 code) and do not throw", () => {
    expect(compareBytecode("0xaabbcc", code("01"), ranges)).toMatchObject({ status: "mismatch", onchainBytes: 3 });
  });
});

describe("published deployment block", () => {
  test("is read from the site's markup", () => {
    expect(publishedDeployBlock('<span class="addr-meta">Deployed at block 137736816</span>')).toBe(137736816n);
    expect(publishedDeployBlock("<p>Deployed at block <b>42</b></p>")).toBe(42n);
    expect(publishedDeployBlock("<p>nothing</p>")).toBeNull();
  });
});

describe("escrow domain separator", () => {
  test("differs per domain version and per address", () => {
    const v2 = escrowDomainSeparator("2", CHAIN_ID, ESCROW);
    expect(v2).not.toBe(escrowDomainSeparator("2.1", CHAIN_ID, ESCROW));
    expect(v2).not.toBe(escrowDomainSeparator("2", CHAIN_ID, ARBITER));
  });
});

describe("httpRpc", () => {
  const reply = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  test("a revert is RpcRevert; any other RPC or HTTP error is a plain failure", async () => {
    await expect(httpRpc("http://x", reply({ error: { code: 3, message: "execution reverted" } })).call(ESCROW, "0x")).rejects.toBeInstanceOf(RpcRevert);
    const boom = httpRpc("http://x", reply({ error: { code: -32000, message: "rate limited" } })).call(ESCROW, "0x");
    await expect(boom).rejects.toThrow(/rate limited/);
    await expect(boom).rejects.not.toBeInstanceOf(RpcRevert);
    await expect(httpRpc("http://x", reply({}, 502)).chainId()).rejects.toThrow(/HTTP 502/);
  });
});

/** A fake chain: `getters` answers escrow view calls; a getter that is not listed reverts like a missing function. */
function fakeRpc(opts: { getters: Record<string, unknown | ((args: readonly unknown[]) => unknown)>; escrowCode?: Hex; chainId?: number }): Rpc {
  return {
    chainId: async () => opts.chainId ?? CHAIN_ID,
    getCode: async (address) => (address.toLowerCase() === ESCROW.toLowerCase() ? (opts.escrowCode ?? "0x6001") : address === USDG.address ? "0x60" : "0x"),
    call: async (to, data) => {
      if (to.toLowerCase() !== ESCROW.toLowerCase()) return encodeFunctionResult({ abi: USDG_ABI, functionName: "decimals", result: 6 });
      const { functionName, args } = decodeFunctionData({ abi: ESCROW_ABI, data });
      if (!(functionName in opts.getters)) throw new RpcRevert("execution reverted");
      const v = opts.getters[functionName];
      return encodeFunctionResult({ abi: ESCROW_ABI, functionName, result: typeof v === "function" ? v(args ?? []) : v } as never);
    },
    logTransactions: async () => [],
    receipt: async () => null,
  };
}

const v2Getters = { usdg: USDG.address, arbiter: ARBITER, verifier: VERIFIER, cap: parseUsdg("50"), owner: ARBITER, ARBITER_TIMEOUT: 14n * 86_400n, domainSeparator: escrowDomainSeparator("2", CHAIN_ID, ESCROW) };
const v21Getters = {
  ...v2Getters, owner: OWNER_V21, TIMEOUT_PAYEE_BPS: 5_000n, pendingOwner: zeroAddress, revoked: () => false,
  domainSeparator: escrowDomainSeparator("2.1", CHAIN_ID, ESCROW),
};
const by = (rs: Result[], name: string) => rs.find((r) => r.name === name)!;
const run = (getters: Record<string, unknown>, over: Partial<Parameters<typeof runChecks>[0]> = {}, escrowCode?: Hex) =>
  runChecks({ config, rpc: fakeRpc({ getters, escrowCode }), publishedBlock: null, artifact: null, ...over });

describe("runChecks", () => {
  test("escrow v2: getters it does not have are 'not present on this version'; the one real finding is owner == arbiter", async () => {
    const rs = await run(v2Getters);
    for (const n of ["TIMEOUT_PAYEE_BPS", "pendingOwner()", "revoked(arbiter)"]) expect(by(rs, n)).toMatchObject({ status: "na" });
    expect(by(rs, "TIMEOUT_PAYEE_BPS").text).toContain("not present on this version");
    expect(rs.filter((r) => r.status === "fail").map((r) => r.name)).toEqual(["owner != arbiter, verifier, relayer"]);
    expect(by(rs, "ARBITER_TIMEOUT").status).toBe("info");
    expect(by(rs, "EIP-712 domain").text).toContain('"2"');
    expect(exitCode(rs)).toBe(1);
  });

  test("escrow v2.1: everything present, nothing fails", async () => {
    const rs = await run(v21Getters);
    expect(rs.filter((r) => r.status === "fail")).toEqual([]);
    expect(by(rs, "TIMEOUT_PAYEE_BPS").text).toContain("5000");
    expect(by(rs, "EIP-712 domain").text).toContain('"2.1"');
    expect(exitCode(rs)).toBe(0);
  });

  test("a server that lies about the arbiter, the cap or the verifier is caught", async () => {
    const rs = await runChecks({
      config: { ...config, arbiter: OWNER_V21, pilotCapUsdg: "500", verifier: null }, rpc: fakeRpc({ getters: v21Getters }), publishedBlock: null, artifact: null,
    });
    expect(rs.filter((r) => r.status === "fail").map((r) => r.name).sort()).toEqual(["escrow.arbiter()", "escrow.cap()", "escrow.verifier()"]);
  });

  test("an owner that is the verifier or the relayer fails, and so does a revoked arbiter", async () => {
    expect(by(await run({ ...v21Getters, owner: VERIFIER }), "owner != arbiter, verifier, relayer").text).toContain("verifier");
    const rs = await run({ ...v21Getters, revoked: ([a]: readonly unknown[]) => a === ARBITER });
    expect(by(rs, "revoked(arbiter)").status).toBe("fail");
    expect(by(rs, "revoked(verifier)").status).toBe("ok");
  });

  test("a domain separator of no known version fails", async () => {
    expect(by(await run({ ...v21Getters, domainSeparator: `0x${"11".repeat(32)}` }), "EIP-712 domain").status).toBe("fail");
  });

  test("an address without code, or the wrong chain, stops the run", async () => {
    expect(by(await run(v21Getters, {}, "0x"), "escrow code").status).toBe("fail");
    const rs = await runChecks({ config, rpc: fakeRpc({ getters: v21Getters, chainId: 1 }), publishedBlock: null, artifact: null });
    expect(by(rs, "rpc chain").status).toBe("fail");
    expect(rs.some((r) => r.name === "escrow code")).toBe(false);
  });

  test("bytecode: MATCH with the immutable masked, MISMATCH otherwise, SKIPPED without an artifact", async () => {
    const onchain = `0x6001${"00".repeat(11)}${ARBITER.slice(2).toLowerCase().padStart(64, "0")}60aa0001` as Hex;
    const artifact = { deployedBytecode: `0x6001${"00".repeat(11)}${"00".repeat(32)}60aa0001`, ranges: [{ start: 13, length: 32 }], source: "out/Escrow.json" };
    const ok = await run(v21Getters, { artifact }, onchain);
    expect(by(ok, "bytecode")).toMatchObject({ status: "ok" });
    expect(by(ok, "bytecode").text).toContain("MATCH");
    expect(by(ok, "immutables in the deployed code").text).toContain(ARBITER);
    const bad = await run(v21Getters, { artifact: { ...artifact, deployedBytecode: artifact.deployedBytecode.replace("6001", "6002") } }, onchain);
    expect(by(bad, "bytecode")).toMatchObject({ status: "fail" });
    expect(by(bad, "bytecode").text).toContain("MISMATCH");
    expect(by(await run(v21Getters, { artifactNote: "no artifact" }), "bytecode")).toMatchObject({ status: "skip", text: "no artifact" });
  });

  test("deployment block: code at the block and none before passes; a later published block fails; no archive state falls back to the creating transaction", async () => {
    const at = (blocks: Record<string, Hex>, extra: Partial<Rpc> = {}): Rpc => ({
      ...fakeRpc({ getters: v21Getters }),
      getCode: async (a, b) => (b === undefined ? "0x6001" : (blocks[String(b)] ?? "0x")),
      ...extra,
    });
    const check = async (rpc: Rpc) => by(await runChecks({ config, rpc, publishedBlock: 100n, artifact: null }), "deployment block");
    expect((await check(at({ "100": "0x6001" }))).status).toBe("ok");
    expect((await check(at({ "100": "0x6001", "99": "0x6001" }))).status).toBe("fail");
    expect((await check(at({}))).status).toBe("fail");
    const noArchive = { getCode: async (_a: Address, b?: bigint) => { if (b !== undefined) throw new Error("historical state is not available"); return "0x6001" as Hex; } };
    const tx = `0x${"ab".repeat(32)}` as Hex;
    const viaReceipt = await check(at({}, { ...noArchive, logTransactions: async () => [tx], receipt: async () => ({ contractAddress: ESCROW, blockNumber: 100n }) }));
    expect(viaReceipt.status).toBe("ok");
    expect(viaReceipt.text).toContain(tx);
    expect((await check(at({}, { ...noArchive, logTransactions: async () => [tx], receipt: async () => ({ contractAddress: null, blockNumber: 100n }) }))).status).toBe("skip");
  });
});
