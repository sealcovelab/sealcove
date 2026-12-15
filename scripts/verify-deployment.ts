/**
 * Check the live SeaLCove deployment without trusting the operator.
 *
 *   bun scripts/verify-deployment.ts [--api https://sealcove.xyz] [--rpc URL] [--artifact path] [--deploy-block N]
 *
 * It reads GET <api>/api/config, then asks the chain (read-only JSON-RPC, no wallet, nothing is sent) whether the
 * escrow the API names is the contract it claims to be:
 *   - the escrow has code; its usdg(), arbiter(), verifier() and cap() equal what /api/config says; the USDG address
 *     equals the one compiled into packages/core;
 *   - owner() is not the arbiter, the verifier or the relayer (v2 deployed owner == arbiter on purpose, so this check
 *     FAILS on v2 and passes on v2.1; that is the finding, not a bug);
 *   - the escrow was created in the block the site publishes (code at that block, none one block earlier);
 *   - the runtime bytecode equals the compiled artifact (contracts/out by default; for the live v2 build
 *     contracts/v2-live and pass --artifact) with the immutable slots masked: MATCH / MISMATCH / SKIPPED.
 * Getters a given contract version does not have (pendingOwner, TIMEOUT_PAYEE_BPS, ...) are reported as "not present on
 * this version", never as failures. Exit code: 0 all checks passed or skipped, 1 a check failed, 2 bad arguments.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeFunctionResult, encodeFunctionData, getAddress, hashDomain, isAddress, isAddressEqual, zeroAddress, type Address, type Hex } from "viem";
import { CHAIN_ID, DEFAULT_RPC_URL, ESCROW_ABI, USDG, USDG_ABI, formatUsdg, parseUsdg } from "@sealcove/core";

// ---- pure parts -----------------------------------------------------------------------------------------------------

export interface ByteRange { start: number; length: number }

/** `immutableReferences` of a solc artifact is `{ astId: [{ start, length }] }`; every slot is one range. */
export function flattenRanges(refs: Record<string, ByteRange[]> | undefined): ByteRange[] {
  return Object.values(refs ?? {}).flat().sort((a, b) => a.start - b.start);
}

const strip = (hex: string): string => (hex.startsWith("0x") ? hex.slice(2) : hex).toLowerCase();

/** Zero the immutable slots (the constructor writes them into the runtime code, so they differ per deployment). */
export function maskImmutables(hex: string, ranges: ByteRange[]): string {
  const body = strip(hex);
  const out = body.split("");
  for (const { start, length } of ranges) {
    if ((start + length) * 2 > body.length) throw new Error(`immutable range ${start}+${length} is outside the ${body.length / 2}-byte code`);
    for (let i = start * 2; i < (start + length) * 2; i++) out[i] = "0";
  }
  return `0x${out.join("")}`;
}

/** The values the constructor baked into the immutable slots, as distinct 32-byte words. */
export function immutableValues(onchain: string, ranges: ByteRange[]): string[] {
  const body = strip(onchain);
  return [...new Set(ranges.map(({ start, length }) => `0x${body.slice(start * 2, (start + length) * 2)}`))];
}

export interface BytecodeVerdict {
  /** match = identical; match-code-only = identical except the trailing compiler metadata (source path or settings differ); mismatch otherwise */
  status: "match" | "match-code-only" | "mismatch";
  onchainBytes: number;
  artifactBytes: number;
  differingBytes: number;
  firstDifference: number | null;
}

/** Compare deployed runtime code with a compiled artifact's `deployedBytecode`, immutable slots masked in both. */
export function compareBytecode(onchain: string, artifact: string, ranges: ByteRange[]): BytecodeVerdict {
  const base = { onchainBytes: strip(onchain).length / 2, artifactBytes: strip(artifact).length / 2 };
  // different lengths: the slots of the artifact do not even fit the deployed code
  if (base.onchainBytes !== base.artifactBytes) return { ...base, status: "mismatch", differingBytes: Math.abs(base.onchainBytes - base.artifactBytes), firstDifference: Math.min(base.onchainBytes, base.artifactBytes) };
  const a = strip(maskImmutables(onchain, ranges));
  const b = strip(maskImmutables(artifact, ranges));
  let differing = 0;
  let first = -1;
  let last = -1;
  for (let i = 0; i < a.length; i += 2) {
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1]) {
      differing++;
      if (first < 0) first = i / 2;
      last = i / 2;
    }
  }
  if (differing === 0) return { ...base, status: "match", differingBytes: 0, firstDifference: null };
  // solc ends the runtime code with CBOR metadata whose length is in the last two bytes
  const metadataBytes = parseInt(b.slice(-4), 16) + 2;
  const onlyMetadata = first >= base.artifactBytes - metadataBytes && last < base.artifactBytes;
  return { ...base, status: onlyMetadata ? "match-code-only" : "mismatch", differingBytes: differing, firstDifference: first };
}

/** The block the site publishes as the escrow's deployment ("Deployed at block 137736816"), or null. */
export function publishedDeployBlock(html: string): bigint | null {
  const m = /Deployed at block\s+(\d+)/i.exec(html.replace(/<[^>]+>/g, " "));
  return m ? BigInt(m[1]!) : null;
}

/** EIP-712 domain separator of the escrow for a given domain version (the contract's name is "SeaLCove Escrow"). */
export function escrowDomainSeparator(version: string, chainId: number, escrow: Address): Hex {
  return hashDomain({
    domain: { name: "SeaLCove Escrow", version, chainId: BigInt(chainId), verifyingContract: escrow },
    types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }] },
  });
}

export const DOMAIN_VERSIONS = ["2", "2.1"] as const;

export type Status = "ok" | "fail" | "skip" | "na" | "info";
export interface Result { status: Status; name: string; text: string }

const LABEL: Record<Status, string> = { ok: "PASS", fail: "FAIL", skip: "SKIP", na: " -- ", info: "INFO" };
export const formatResult = (r: Result): string => `[${LABEL[r.status]}] ${r.name}: ${r.text}`;

/** The process exit code for a list of results: 1 if any check failed. */
export const exitCode = (results: Result[]): number => (results.some((r) => r.status === "fail") ? 1 : 0);

const same = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && isAddress(a) && isAddress(b) && isAddressEqual(a, b);

// ---- chain access ---------------------------------------------------------------------------------------------------

/** The call reverted (for a missing function: the selector matched nothing). Other RPC and network errors are plain Errors. */
export class RpcRevert extends Error {}

export interface Rpc {
  chainId(): Promise<number>;
  getCode(address: Address, block?: bigint): Promise<Hex>;
  call(to: Address, data: Hex): Promise<Hex>;
  /** transaction hashes of the logs the address emitted in one block */
  logTransactions(address: Address, block: bigint): Promise<Hex[]>;
  /** the receipt's `contractAddress` (null unless the transaction created a contract) and block, or null if unknown */
  receipt(hash: Hex): Promise<{ contractAddress: Address | null; blockNumber: bigint } | null>;
}

export function httpRpc(url: string, fetcher: typeof fetch = fetch): Rpc {
  let id = 0;
  const send = async (method: string, params: unknown[]): Promise<unknown> => {
    const res = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`RPC ${method}: HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
    if (body.error) {
      if (body.error.code === 3 || /revert|invalid opcode|out of gas/i.test(body.error.message)) throw new RpcRevert(body.error.message);
      throw new Error(`RPC ${method}: ${body.error.message}`);
    }
    return body.result;
  };
  return {
    chainId: async () => Number(BigInt((await send("eth_chainId", [])) as string)),
    getCode: async (address, block) => (await send("eth_getCode", [address, block === undefined ? "latest" : `0x${block.toString(16)}`])) as Hex,
    call: async (to, data) => (await send("eth_call", [{ to, data }, "latest"])) as Hex,
    logTransactions: async (address, block) => {
      const logs = (await send("eth_getLogs", [{ address, fromBlock: `0x${block.toString(16)}`, toBlock: `0x${block.toString(16)}` }])) as { transactionHash: Hex }[];
      return [...new Set(logs.map((l) => l.transactionHash))];
    },
    receipt: async (hash) => {
      const r = (await send("eth_getTransactionReceipt", [hash])) as { contractAddress: Address | null; blockNumber: Hex } | null;
      return r && { contractAddress: r.contractAddress, blockNumber: BigInt(r.blockNumber) };
    },
  };
}

type Getter = { present: true; value: unknown } | { present: false };

/** Read one view function. A revert or an empty answer means this contract version does not have it. */
async function read(rpc: Rpc, to: Address, abi: typeof ESCROW_ABI | typeof USDG_ABI, functionName: string, args: unknown[] = []): Promise<Getter> {
  const data = encodeFunctionData({ abi, functionName, args } as never);
  let raw: Hex;
  try {
    raw = await rpc.call(to, data);
  } catch (e) {
    if (e instanceof RpcRevert) return { present: false };
    throw e;
  }
  if (raw === "0x") return { present: false };
  return { present: true, value: decodeFunctionResult({ abi, functionName, data: raw } as never) };
}

// ---- the checks -----------------------------------------------------------------------------------------------------

export interface Config {
  chainId: number;
  escrow: Address;
  usdg: { address: Address; name?: string; decimals?: number };
  arbiter: Address;
  verifier: Address | null;
  relayer: Address;
  pilotCapUsdg: string;
  arbiterTimeoutDays?: number;
  rpcUrl?: string;
}

export interface Artifact { deployedBytecode: string; ranges: ByteRange[]; source: string }

export interface Inputs {
  config: Config;
  rpc: Rpc;
  /** the block the operator published for the escrow's creation, if known */
  publishedBlock: bigint | null;
  artifact: Artifact | null;
  artifactNote?: string;
}

export async function runChecks({ config, rpc, publishedBlock, artifact, artifactNote }: Inputs): Promise<Result[]> {
  const out: Result[] = [];
  const add = (status: Status, name: string, text: string) => void out.push({ status, name, text });
  const escrow = getAddress(config.escrow);

  add(config.chainId === CHAIN_ID ? "ok" : "fail", "api chain", `/api/config says chainId ${config.chainId} (expected ${CHAIN_ID})`);
  const chain = await rpc.chainId();
  add(chain === CHAIN_ID ? "ok" : "fail", "rpc chain", `the RPC answers chainId ${chain}`);
  if (chain !== CHAIN_ID) return out;
  add(same(config.usdg.address, USDG.address) ? "ok" : "fail", "usdg vs packages/core", `config ${config.usdg.address}, packages/core ${USDG.address}`);

  const code = await rpc.getCode(escrow);
  if (code === "0x") {
    add("fail", "escrow code", `no contract at ${escrow}`);
    return out;
  }
  add("ok", "escrow code", `${escrow}: ${(code.length - 2) / 2} bytes of runtime code`);

  const get = (fn: string, args: unknown[] = []) => read(rpc, escrow, ESCROW_ABI, fn, args);
  const addr = async (fn: string): Promise<Address | null> => {
    const g = await get(fn);
    return g.present ? getAddress(g.value as Address) : null;
  };

  const usdg = await addr("usdg");
  add(same(usdg, config.usdg.address) ? "ok" : "fail", "escrow.usdg()", `chain ${usdg ?? "(missing)"}, config ${config.usdg.address}`);
  const token = await rpc.getCode(getAddress(config.usdg.address));
  add(token === "0x" ? "fail" : "ok", "usdg code", token === "0x" ? "no contract at the USDG address" : `${(token.length - 2) / 2} bytes`);
  const dec = await read(rpc, getAddress(config.usdg.address), USDG_ABI, "decimals");
  add(dec.present && Number(dec.value) === USDG.decimals ? "ok" : "fail", "usdg.decimals()", dec.present ? String(dec.value) : "(missing)");

  const arbiter = await addr("arbiter");
  add(same(arbiter, config.arbiter) ? "ok" : "fail", "escrow.arbiter()", `chain ${arbiter ?? "(missing)"}, config ${config.arbiter}`);
  const verifier = await addr("verifier");
  add(same(verifier, config.verifier ?? zeroAddress) ? "ok" : "fail", "escrow.verifier()", `chain ${verifier ?? "(missing)"}, config ${config.verifier ?? "none (auto-release off)"}`);

  const cap = await get("cap");
  if (!cap.present) add("fail", "escrow.cap()", "missing");
  else add((cap.value as bigint) === parseUsdg(config.pilotCapUsdg) ? "ok" : "fail", "escrow.cap()", `${formatUsdg(cap.value as bigint)} USDG on chain (${cap.value} units), config pilotCapUsdg ${config.pilotCapUsdg}`);

  const owner = await addr("owner");
  if (!owner) add("fail", "escrow.owner()", "missing");
  else {
    const clash = ([["arbiter", arbiter], ["verifier", verifier], ["relayer", config.relayer]] as const).filter(([, a]) => same(owner, a)).map(([n]) => n);
    const ownerCode = await rpc.getCode(owner);
    add(clash.length === 0 ? "ok" : "fail", "owner != arbiter, verifier, relayer",
      clash.length === 0
        ? `owner ${owner} (${ownerCode === "0x" ? "plain account" : "contract"}) is a different account from all three`
        : `owner ${owner} is the same account as the ${clash.join(" and ")} (escrow v2 was deployed this way: one wallet owns and arbitrates; v2.1 forbids it)`);
  }

  const timeout = await get("ARBITER_TIMEOUT");
  if (!timeout.present) add("na", "ARBITER_TIMEOUT", "not present on this version");
  else {
    const secs = timeout.value as bigint;
    const expected = config.arbiterTimeoutDays === undefined ? null : BigInt(config.arbiterTimeoutDays) * 86_400n;
    const bad = expected !== null && secs !== expected;
    add(bad ? "fail" : "info", "ARBITER_TIMEOUT", `${secs} s = ${Number(secs) / 86_400} days${bad ? ` (config says ${config.arbiterTimeoutDays} days)` : ""}`);
  }
  const bps = await get("TIMEOUT_PAYEE_BPS");
  add(bps.present ? "info" : "na", "TIMEOUT_PAYEE_BPS", bps.present ? `${bps.value} of 10000 (payee's share when a dispute times out)` : "not present on this version (a timed-out dispute refunds the payer in full)");
  const pending = await get("pendingOwner");
  add(pending.present ? "info" : "na", "pendingOwner()", pending.present ? (pending.value === zeroAddress ? "none (no ownership transfer in flight)" : `${pending.value} (an ownership transfer is waiting for acceptOwnership)`) : "not present on this version (the owner is immutable)");
  for (const [who, a] of [["arbiter", arbiter], ["verifier", verifier]] as const) {
    if (!a || a === zeroAddress) continue;
    const rev = await get("revoked", [a]);
    add(!rev.present ? "na" : rev.value ? "fail" : "ok", `revoked(${who})`, rev.present ? (rev.value ? `the ${who} key is revoked on chain` : `the ${who} key is not revoked`) : "not present on this version");
  }

  const sep = await get("domainSeparator");
  if (!sep.present) add("na", "EIP-712 domain", "domainSeparator() not present on this version");
  else {
    const version = DOMAIN_VERSIONS.find((v) => escrowDomainSeparator(v, CHAIN_ID, escrow).toLowerCase() === (sep.value as string).toLowerCase());
    add(version ? "info" : "fail", "EIP-712 domain", version ? `domain version "${version}" (clients sign for exactly this)` : `separator ${sep.value} matches neither version "2" nor "2.1" of "SeaLCove Escrow" for this address`);
  }

  // deployment block: the code exists at the published block and not one block earlier; a node without historical state
  // is asked for the creating transaction instead (an event emitted in that block whose receipt created this address)
  if (publishedBlock === null) add("skip", "deployment block", "no published block found (pass --deploy-block N)");
  else {
    try {
      const at = await rpc.getCode(escrow, publishedBlock);
      const before = publishedBlock > 0n ? await rpc.getCode(escrow, publishedBlock - 1n) : "0x";
      if (at === "0x") add("fail", "deployment block", `no code at the published block ${publishedBlock}`);
      else if (before !== "0x") add("fail", "deployment block", `the code already exists at block ${publishedBlock - 1n}; the published block ${publishedBlock} is not the creation block`);
      else add("ok", "deployment block", `created in block ${publishedBlock}, as published`);
    } catch {
      let creation: Hex | null = null;
      try {
        for (const tx of await rpc.logTransactions(escrow, publishedBlock)) {
          const r = await rpc.receipt(tx);
          if (r && r.blockNumber === publishedBlock && same(r.contractAddress, escrow)) creation = tx;
        }
      } catch { /* reported as skipped below */ }
      if (creation) add("ok", "deployment block", `transaction ${creation} in the published block ${publishedBlock} created this contract`);
      else add("skip", "deployment block", `this RPC has no historical state and no creating transaction was found in block ${publishedBlock} (check the explorer)`);
    }
  }

  if (!artifact) add("skip", "bytecode", artifactNote ?? "no compiled artifact");
  else {
    const verdict = compareBytecode(code, artifact.deployedBytecode, artifact.ranges);
    const slots = `${artifact.ranges.length} immutable slot(s) masked`;
    if (verdict.status === "match") add("ok", "bytecode", `MATCH: runtime code equals ${artifact.source} (${slots})`);
    else if (verdict.status === "match-code-only") add("ok", "bytecode", `MATCH (executable code only): ${verdict.differingBytes} trailing metadata byte(s) differ, because the compiler embeds source path and settings (${slots}; ${artifact.source})`);
    else add("fail", "bytecode", `MISMATCH against ${artifact.source}: ${verdict.onchainBytes} bytes on chain vs ${verdict.artifactBytes} compiled, ${verdict.differingBytes} differing byte(s), first at offset ${verdict.firstDifference}. The artifact was built from a different source than the deployed contract (the live v2 source is contracts/v2-live in the public repo, git tag escrow-v2-live in the private one)`);
    if (verdict.status !== "mismatch") {
      const vals = immutableValues(code, artifact.ranges).map((w) => (/^0x0{24}/.test(w) ? getAddress(`0x${w.slice(26)}`) : w));
      add("info", "immutables in the deployed code", vals.join(", "));
    }
  }
  return out;
}

// ---- CLI ------------------------------------------------------------------------------------------------------------

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function loadArtifact(path: string): Artifact {
  const j = JSON.parse(readFileSync(path, "utf8")) as { deployedBytecode?: { object?: string; immutableReferences?: Record<string, ByteRange[]> } };
  const obj = j.deployedBytecode?.object;
  if (!obj || obj === "0x") throw new Error(`${path} has no deployedBytecode`);
  return { deployedBytecode: obj.startsWith("0x") ? obj : `0x${obj}`, ranges: flattenRanges(j.deployedBytecode?.immutableReferences), source: path.replace(`${REPO}/`, "") };
}

interface Options { api: string; rpc?: string; artifact?: string; deployBlock?: bigint }

function usage(msg: string): never {
  console.error(`${msg}\nusage: bun scripts/verify-deployment.ts [--api https://sealcove.xyz] [--rpc URL] [--artifact path] [--deploy-block N]`);
  process.exit(2);
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { api: "https://sealcove.xyz" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => argv[++i] ?? usage(`${a} needs a value`);
    if (a === "--api") opts.api = next().replace(/\/+$/, "");
    else if (a === "--rpc") opts.rpc = next();
    else if (a === "--artifact") opts.artifact = resolve(next());
    else if (a === "--deploy-block") {
      const v = next();
      if (!/^\d+$/.test(v)) usage("--deploy-block needs a block number");
      opts.deployBlock = BigInt(v);
    } else usage(`unknown argument ${a}`);
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  console.log(`SeaLCove deployment check: API ${opts.api}`);
  let config: Config;
  try {
    const res = await fetch(`${opts.api}/api/config`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    config = (await res.json()) as Config;
    if (!config.escrow || !config.usdg?.address || !config.arbiter) throw new Error("not a SeaLCove /api/config answer");
  } catch (e) {
    console.log(formatResult({ status: "fail", name: "api config", text: `${opts.api}/api/config: ${(e as Error).message}` }));
    process.exit(1);
  }
  const rpcUrl = opts.rpc ?? config.rpcUrl ?? DEFAULT_RPC_URL;
  console.log(`escrow ${config.escrow}, RPC ${rpcUrl}\n`);

  // the creation block the operator publishes: --deploy-block, else the site page, else this checkout's copy of it
  let published = opts.deployBlock ?? null;
  if (published === null) {
    try {
      published = publishedDeployBlock(await (await fetch(`${opts.api}/`, { signal: AbortSignal.timeout(20_000) })).text());
    } catch { /* fall through to the local copy */ }
  }
  const localSite = resolve(REPO, "site", "index.html");
  if (published === null && existsSync(localSite)) published = publishedDeployBlock(readFileSync(localSite, "utf8"));

  const artifactPath = opts.artifact ?? resolve(REPO, "contracts", "out", "SealCoveEscrow.sol", "SealCoveEscrow.json");
  let artifact: Artifact | null = null;
  let artifactNote: string | undefined;
  if (existsSync(artifactPath)) artifact = loadArtifact(artifactPath);
  else artifactNote = `no artifact at ${artifactPath}; run \`cd contracts && forge build\` (live v2: \`cd contracts/v2-live && forge build\`, then pass --artifact contracts/v2-live/out/SealCoveEscrow.sol/SealCoveEscrow.json)`;

  let results: Result[];
  try {
    results = await runChecks({ config, rpc: httpRpc(rpcUrl), publishedBlock: published, artifact, artifactNote });
  } catch (e) {
    console.log(formatResult({ status: "fail", name: "rpc", text: (e as Error).message }));
    process.exit(1);
  }
  for (const r of results) console.log(formatResult(r));
  const count = (s: Status) => results.filter((r) => r.status === s).length;
  console.log(`\nRESULT: ${count("fail") === 0 ? "OK" : "FAILED"} (${count("ok")} passed, ${count("fail")} failed, ${count("skip")} skipped)`);
  console.log("This reads public chain state and compares bytecode. It is not an audit; the contract is unaudited.");
  process.exit(exitCode(results));
}

if (import.meta.main) await main();
