/**
 * The contract scanner: verified source from Sourcify, a few facts from the chain, and Slither's findings from the
 * sandboxed `sealcove-scan` service. Automated checks, not an audit: it reports what a static analyzer flags, which
 * includes false alarms and misses whole classes of bugs.
 */
import { createPublicClient, getAddress, http, isAddress, zeroAddress, type Address } from "viem";
import { robinhoodChain } from "@sealcove/core";
import { powersOf, type ScanReport, type ScanState } from "../../app/src/scan-model.ts";
import { HttpError, bad, notFound } from "./http.ts";
import { RateLimiter, enforce } from "./limits.ts";
import type { Deps } from "./model.ts";

export interface SourceRecord {
  match: "exact" | "partial";
  compiler: string;
  contract: string;
  abi: Record<string, unknown>[];
  sources: Record<string, string>;
  settings: Record<string, unknown>;
  /** The implementation behind it, when Sourcify sees a proxy. */
  implementation: Address | null;
}
export type AnalyzerResult = Pick<ScanReport, "findings"> & { counts: NonNullable<ScanReport["counts"]> };
export interface ScanParts {
  /** Verified source for an address; null when it is not verified. */
  lookup: (address: Address) => Promise<SourceRecord | null>;
  /** Runs the analyzer; throws an Error whose message may be shown to the visitor. */
  analyze: (record: SourceRecord) => Promise<AnalyzerResult>;
  owner: (address: Address) => Promise<Address | null>;
}

const MAX_SOURCE_REPLY = 4_000_000;

export function sourcifyLookup(chainId: number, base = "https://sourcify.dev/server"): ScanParts["lookup"] {
  return async (address) => {
    const res = await fetch(`${base}/v2/contract/${chainId}/${address}?fields=compilation,stdJsonInput,abi,proxyResolution`, { signal: AbortSignal.timeout(20_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Sourcify answered ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_SOURCE_REPLY) throw new HttpError(422, "this contract's source is too large to scan");
    const body = JSON.parse(text) as {
      match?: string | null;
      abi?: Record<string, unknown>[];
      compilation?: { compilerVersion: string; fullyQualifiedName: string; language: string };
      stdJsonInput?: { sources: Record<string, { content: string }>; settings?: Record<string, unknown> };
      proxyResolution?: { isProxy?: boolean; implementations?: { address: string }[] } | null;
    };
    if (!body.match || !body.compilation || !body.stdJsonInput) return null;
    if (body.compilation.language !== "Solidity") throw new HttpError(422, "only Solidity contracts can be scanned");
    const implementation = body.proxyResolution?.isProxy ? body.proxyResolution.implementations?.[0]?.address : undefined;
    return {
      match: body.match === "exact_match" ? "exact" : "partial",
      compiler: body.compilation.compilerVersion.split("+")[0]!,
      contract: body.compilation.fullyQualifiedName,
      abi: body.abi ?? [],
      sources: Object.fromEntries(Object.entries(body.stdJsonInput.sources).map(([name, s]) => [name, s.content])),
      settings: body.stdJsonInput.settings ?? {},
      implementation: implementation && isAddress(implementation) ? getAddress(implementation) : null,
    };
  };
}

/** The `sealcove-scan` service on its unix socket (see scanner/scan_server.py). */
export function socketAnalyzer(socket: string): ScanParts["analyze"] {
  return async ({ compiler, sources, settings }) => {
    let res: Response;
    try {
      res = await fetch("http://scan/scan", { unix: socket, method: "POST", body: JSON.stringify({ compiler, sources, settings }), signal: AbortSignal.timeout(110_000) });
    } catch (e) {
      console.error(`[api] scanner unreachable: ${e instanceof Error ? e.message : String(e)}`);
      throw new Error("the analyzer is not answering");
    }
    const body = (await res.json()) as AnalyzerResult & { error?: string };
    if (!res.ok) throw new Error(body.error ?? "the analyzer refused this contract");
    return body;
  };
}

export function chainOwner(rpcUrl: string): ScanParts["owner"] {
  const client = createPublicClient({ chain: robinhoodChain(rpcUrl), transport: http(rpcUrl) });
  const abi = [{ type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
  return (address) => client.readContract({ address, abi, functionName: "owner" }).catch(() => null);
}

const DONE_TTL = 3600;
const RETRY_TTL = 120;
const MAX_JOBS = 500;
const MAX_WAITING = 5;

/** One scan at a time (the host is small); results are kept in memory for an hour and shared by everyone. */
export function createScanner(d: Deps, parts: ScanParts) {
  const jobs = new Map<Address, { state: ScanState; at: number; done: Promise<unknown> }>();
  const perIp = new RateLimiter(10, 86_400);
  const total = new RateLimiter(200, 86_400);
  let waiting = 0;
  let queue: Promise<unknown> = Promise.resolve();

  const parse = (value: unknown): Address => {
    if (typeof value !== "string" || !isAddress(value, { strict: false })) throw bad("address must be a 0x contract address");
    return getAddress(value.toLowerCase());
  };
  const fresh = (address: Address): ScanState | null => {
    const job = jobs.get(address);
    if (!job) return null;
    if (job.state.status !== "running" && d.now() - job.at > (job.state.status === "done" ? DONE_TTL : RETRY_TTL)) return null;
    return job.state;
  };

  async function run(address: Address): Promise<ScanState> {
    const own = await parts.lookup(address);
    if (!own) return { status: "unverified", implementation: null };
    const code = own.implementation ? await parts.lookup(own.implementation) : own;
    if (!code) return { status: "unverified", implementation: own.implementation };
    // state lives at the address the visitor asked about, so owner() is read there even behind a proxy
    const owner = code.abi.some((f) => f.type === "function" && f.name === "owner") ? await parts.owner(address) : null;
    let analyzed: AnalyzerResult | null = null;
    let analyzerError: string | null = null;
    try {
      analyzed = await parts.analyze(code);
    } catch (e) {
      analyzerError = e instanceof Error ? e.message : String(e);
    }
    return {
      status: "done",
      report: {
        address,
        implementation: own.implementation,
        contract: code.contract,
        compiler: code.compiler,
        match: code.match,
        owner: owner === zeroAddress ? zeroAddress : owner,
        powers: powersOf(code.abi),
        counts: analyzed?.counts ?? null,
        findings: analyzed?.findings ?? [],
        analyzerError,
        scannedAt: d.now(),
      },
    };
  }

  function enqueue(address: Address) {
    enforce(total, "all", d.now(), "the scanner has reached its limit for today; try again tomorrow");
    const job = { state: { status: "running" } as ScanState, at: d.now(), done: Promise.resolve() as Promise<unknown> };
    jobs.delete(address);
    jobs.set(address, job);
    if (jobs.size > MAX_JOBS) jobs.delete(jobs.keys().next().value!);
    waiting++;
    queue = job.done = queue
      .then(() => run(address))
      .then(
        (state) => void (job.state = state),
        (e) => {
          if (!(e instanceof HttpError)) console.error(`[api] scan failed: ${e instanceof Error ? e.message : String(e)}`);
          job.state = { status: "failed", error: e instanceof HttpError ? e.message : "the scan failed; try again in a few minutes" };
        },
      )
      .then(() => {
        job.at = d.now();
        waiting--;
      });
    return job;
  }

  function start(ip: string, body: Record<string, unknown>): ScanState {
    const address = parse(body.address);
    const known = fresh(address);
    if (known) return known;
    if (waiting >= MAX_WAITING) throw new HttpError(429, "the scanner is busy; try again in a minute", { "retry-after": "60" });
    enforce(perIp, ip, d.now(), "you have used today's scans from this address; try again tomorrow");
    return enqueue(address).state;
  }

  /**
   * The finished scan of an address, for a caller that holds the request open. It never waits behind other scans:
   * a paid request must not outlive the connection it is answered on.
   */
  async function report(address: Address): Promise<ScanState> {
    const busy = () => new HttpError(429, "the scanner is busy; nothing was charged, try again in a minute", { "retry-after": "60" });
    const known = fresh(address);
    if (known && known.status !== "running") return known;
    if (known || waiting > 0) throw busy();
    const job = enqueue(address);
    await job.done;
    return job.state;
  }

  return {
    parse,
    report,
    start,
    get(value: string): ScanState {
      const state = fresh(parse(value));
      if (!state) throw notFound("no recent scan of this address; start one with POST /api/scan");
      return state;
    },
    /** Resolves when nothing is queued (tests). */
    idle: () => queue,
  };
}
