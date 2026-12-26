import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAIN_ID,
  DEPLOYMENT,
  ESCROW_ABI,
  Status,
  deriveSealingKeys,
  parseRecoveryCode,
  receiptHashOf,
  sealTo,
  sealingMessage,
  sha256Hex,
  termsHashOf,
  toBase64,
  utf8,
  type AgreementTuple,
  type Hex,
} from "@sealcove/core";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionResult, zeroAddress, zeroHash, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { OUTPUT_TAIL_BYTES, dockerArgs, runSandbox, writeArtifacts } from "../src/sandbox.ts";
import { verifyProof, type ChainReader } from "../src/verify.ts";

const ENTRY = join(import.meta.dir, "../src/index.ts");
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "mcp-cli-test-"));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// one home for every run, never the operator's
const HOME = tmp();

/** Runs the entry asynchronously: the fake server below lives in this process. */
async function cli(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn([process.execPath, ENTRY, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, code };
}

const mode = (path: string) => statSync(path).mode & 0o777;
const configOf = (stdout: string) =>
  JSON.parse(stdout.slice(stdout.indexOf("{\n"), stdout.indexOf("\n}\n") + 2)).mcpServers.sealcove as {
    command: string;
    args: string[];
    env: Record<string, string>;
  };

describe("sealcove-mcp init", () => {
  test("creates private files once, keeps them on the next run and never prints the key", async () => {
    const dir = join(tmp(), "agent");
    const first = await cli(["init", "--dir", dir]);
    expect(first.code).toBe(0);
    const key = readFileSync(join(dir, "agent.key"), "utf8").trim();
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, "agent.key"))).toBe(0o600);
    expect(existsSync(join(dir, "recovery.code"))).toBe(false);
    const address = privateKeyToAccount(key as Hex).address;
    expect(first.stdout).toContain(address);
    expect(first.stdout + first.stderr).not.toContain(key.slice(2));
    expect(first.stdout).toContain("claude mcp add sealcove --env SEALCOVE_KEY_FILE=");
    expect(configOf(first.stdout)).toEqual({
      command: "npx",
      args: ["-y", "@sealcove/mcp"],
      env: {
        SEALCOVE_KEY_FILE: join(dir, "agent.key"),
        SEALCOVE_URL: DEPLOYMENT.url,
        SEALCOVE_ESCROW: DEPLOYMENT.escrow,
        SEALCOVE_ARBITER: DEPLOYMENT.arbiter,
        SEALCOVE_MAX_LOCK: "5",
      },
    });

    chmodSync(join(dir, "agent.key"), 0o644);
    const second = await cli(["init", "--dir", dir, "--recovery"]);
    expect(readFileSync(join(dir, "agent.key"), "utf8").trim()).toBe(key);
    expect(mode(join(dir, "agent.key"))).toBe(0o600);
    expect(second.stdout).toContain(address);
    const code = readFileSync(join(dir, "recovery.code"), "utf8").trim();
    expect(parseRecoveryCode(code)).toHaveLength(32);
    expect(mode(join(dir, "recovery.code"))).toBe(0o600);
    expect(second.stdout + second.stderr).not.toContain(key.slice(2));
    expect(second.stdout).not.toContain(code);

    // an existing code stays in the config without the flag, and is not replaced with it
    const third = await cli(["init", "--dir", dir]);
    expect(configOf(third.stdout).env.SEALCOVE_RECOVERY_CODE_FILE).toBe(join(dir, "recovery.code"));
    await cli(["init", "--dir", dir, "--recovery"]);
    expect(readFileSync(join(dir, "recovery.code"), "utf8").trim()).toBe(code);
  }, 60_000);

  test("another server gets no mainnet pins; a broken key file is reported without its content", async () => {
    const dir = tmp();
    const other = await cli(["init", "--dir", dir, "--url", "http://127.0.0.1:8787/"]);
    expect(configOf(other.stdout).env).toEqual({
      SEALCOVE_KEY_FILE: join(dir, "agent.key"),
      SEALCOVE_URL: "http://127.0.0.1:8787",
      SEALCOVE_MAX_LOCK: "5",
    });
    expect(other.stdout).not.toContain(DEPLOYMENT.escrow);

    writeFileSync(join(dir, "agent.key"), "0xfeedfeedfeed\n");
    const broken = await cli(["init", "--dir", dir]);
    expect(broken.code).toBe(2);
    expect(broken.stderr).toContain("32 bytes");
    expect(broken.stdout + broken.stderr).not.toContain("feedfeed");
  }, 60_000);
});

// ---------------------------------------------------------------- verify

const TASK = "0123456789abcdef";
const ESCROW = DEPLOYMENT.escrow as Address;
const REQUESTER = "0x1111111111111111111111111111111111111111" as Address;
const WORKER = "0x2222222222222222222222222222222222222222" as Address;
const OTHER = "0x3333333333333333333333333333333333333333" as Address;
const COMMITMENT = `0x${"ab".repeat(32)}` as Hex;
const RECEIPT = { artifactHash: `0x${"cd".repeat(32)}` as Hex, note: "done", verifier: null, deliveredAt: 1 };
const AGREEMENT = `0x${"01".repeat(32)}` as Hex;
const TX = `0x${"77".repeat(32)}` as Hex;

const tuple = (status: number): AgreementTuple => [
  REQUESTER, WORKER, 3_000_000n, 2_000_000_000n, status, termsHashOf(COMMITMENT), 72 * 3600, 0n, 0n, OTHER, zeroAddress, receiptHashOf(RECEIPT),
];

const resolvedLog = (toPayee: bigint) => ({
  address: ESCROW,
  topics: encodeEventTopics({ abi: ESCROW_ABI, eventName: "Resolved", args: { id: AGREEMENT } }) as [Hex, ...Hex[]],
  data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [toPayee, 3_000_000n - toPayee]),
});

interface Served {
  task: { id: string; requester: Address; worker: Address; commitment: Hex; deadlineAt: number; reviewWindowHours: number };
  chain: { chainId: number; escrow: string };
  milestones: {
    index: number;
    amountUsdg: string;
    status: string;
    agreementId: Hex;
    receipt: typeof RECEIPT | { artifactHash: Hex; note: string; verifier: null; deliveredAt: number };
    releaseHow: null;
    resolution: { toPayeeUsdg: string; toPayerUsdg: string; tx: string } | null;
    txs: { release: null; refund: null; resolve: null };
  }[];
}

function proof(status: "delivered" | "released" | "split"): Served {
  return {
    task: { id: TASK, requester: REQUESTER, worker: WORKER, commitment: COMMITMENT, deadlineAt: 2_000_000_000, reviewWindowHours: 72 },
    chain: { chainId: CHAIN_ID, escrow: ESCROW as string },
    milestones: [
      {
        index: 0,
        amountUsdg: "3",
        status,
        agreementId: AGREEMENT,
        receipt: { ...RECEIPT },
        releaseHow: null,
        resolution: status === "split" ? { toPayeeUsdg: "1", toPayerUsdg: "2", tx: TX } : null,
        txs: { release: null, refund: null, resolve: null },
      },
    ],
  };
}

const reader = (status: number, toPayee = 1_000_000n) =>
  ({
    getChainId: async () => CHAIN_ID,
    readContract: async () => tuple(status),
    getTransactionReceipt: async () => ({ status: "success", logs: [resolvedLog(toPayee)] }),
  }) as unknown as ChainReader;

const check = (p: unknown, chain: ChainReader) => verifyProof(p, chain, { taskId: TASK, escrow: ESCROW });

describe("sealcove-mcp verify", () => {
  test("matching data: delivery and payment are reported apart", async () => {
    const delivered = await check(proof("delivered"), reader(Status.Delivered));
    expect(delivered).toMatchObject({ ok: true, milestones: [{ deliveryRecorded: true, paidUsdg: "0", mismatches: [] }] });
    const released = await check(proof("released"), reader(Status.Released));
    expect(released).toMatchObject({ ok: true, milestones: [{ deliveryRecorded: true, paidUsdg: "3", payee: WORKER }] });
    const split = await check(proof("split"), reader(Status.Split));
    expect(split).toMatchObject({ ok: true, milestones: [{ paidUsdg: "1" }] });
  });

  test("a tampered receipt, amount, payee, state, split or escrow fails", async () => {
    const tampered: [string, (p: Served) => void, RegExp][] = [
      ["receipt", (p) => (p.milestones[0]!.receipt.note = "all tests pass"), /receipt/],
      ["amount", (p) => (p.milestones[0]!.amountUsdg = "30"), /amount/],
      ["payee", (p) => (p.task.worker = OTHER), /payee/],
      ["state", (p) => (p.milestones[0]!.status = "released"), /status/],
      ["terms", (p) => (p.task.commitment = `0x${"ef".repeat(32)}`), /terms/],
      ["escrow", (p) => (p.chain.escrow = OTHER), /escrow/],
    ];
    for (const [name, tamper, message] of tampered) {
      const p = proof("delivered");
      tamper(p);
      const report = await check(p, reader(Status.Delivered));
      expect(report.ok, name).toBe(false);
      expect([...report.mismatches, ...report.milestones[0]!.mismatches].join("; "), name).toMatch(message);
    }
    const split = await check(proof("split"), reader(Status.Split, 0n));
    expect(split.milestones[0]).toMatchObject({ paidUsdg: "0", mismatches: [expect.stringMatching(/the chain paid the worker 0/)] });
    const twice = proof("delivered");
    twice.milestones.push({ ...twice.milestones[0]!, index: 1 });
    expect((await check(twice, reader(Status.Delivered))).mismatches).toEqual(["two milestones point at the same agreement"]);
  });

  test("the command reads proof and chain over HTTP and exits non-zero on a mismatch", async () => {
    let served = proof("delivered");
    const agreement = encodeFunctionResult({ abi: ESCROW_ABI, functionName: "agreements", result: [...tuple(Status.Delivered)] });
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === `/api/proof/${TASK}`) return Response.json(served);
        const call = (await req.json()) as { id: number; method: string };
        const result = call.method === "eth_chainId" ? `0x${CHAIN_ID.toString(16)}` : call.method === "eth_call" ? agreement : null;
        return Response.json({ jsonrpc: "2.0", id: call.id, result });
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      const good = await cli(["verify", TASK, "0", "--rpc", url], { SEALCOVE_URL: url });
      expect(good.code).toBe(0);
      expect(good.stdout).toContain("delivery recorded on chain: yes");
      expect(good.stdout).toContain("paid: no");
      expect(good.stdout).toContain("NOT checked: whether the work meets the requirements");
      served = proof("delivered");
      served.milestones[0]!.amountUsdg = "4";
      const bad = await cli(["verify", TASK, "--json", "--rpc", url], { SEALCOVE_URL: url });
      expect(bad.code).toBe(1);
      expect(JSON.parse(bad.stdout)).toMatchObject({ ok: false, escrow: ESCROW });
    } finally {
      server.stop(true);
    }
  }, 60_000);
});

// ---------------------------------------------------------------- test (sandbox)

const artifact = (name: string, text = name) => ({ name, mime: "text/plain", dataB64: toBase64(utf8(text)), sha256: sha256Hex(text) });

/** A stand-in `docker` binary: `body` is a shell `case` on the subcommand, with `$STATE` for what it records. */
function fakeDocker(body: string): { bin: string; state: string } {
  const state = tmp();
  const bin = join(state, "docker");
  writeFileSync(bin, `#!/bin/sh\nSTATE='${state}'\ncase "$1" in\n${body}\nesac\n`, { mode: 0o755 });
  return { bin, state };
}

describe("sealcove-mcp test", () => {
  test("writes plain file names only, keeps duplicates apart, skips links", () => {
    const root = tmp();
    const dir = join(root, "work");
    Bun.spawnSync(["mkdir", dir]);
    const out = writeArtifacts(
      [
        artifact("../escape.sh"), artifact("/etc/passwd"), artifact("a/b.js"), artifact("..\\c"), artifact(".."), artifact(""), artifact("nul\0byte"),
        artifact("main.js", "one"), artifact("main.js", "two"), artifact("Main.js", "three"),
        { name: "big.bin", mime: "application/octet-stream", url: "https://example.com/big", sha256: zeroHash },
      ],
      dir,
    );
    expect(out.files).toEqual(["main.js", "main-2.js", "Main-3.js"]);
    expect(out.skipped.map((s) => s.name)).toEqual(["../escape.sh", "/etc/passwd", "a/b.js", "..\\c", "..", "", "nul\0byte", "big.bin"]);
    expect(readdirSync(root)).toEqual(["work"]);
    expect(readdirSync(dir).sort()).toEqual(["Main-3.js", "main-2.js", "main.js"]);
    expect(readFileSync(join(dir, "main-2.js"), "utf8")).toBe("two");
    expect(mode(join(dir, "main.js"))).toBe(0o644);
  });

  test("the container has no network, no writable disk, no root, no capabilities and bounded resources", () => {
    const args = dockerArgs({ name: "n", dir: "/tmp/w", image: "node:22", command: ["node", "--test"] });
    const line = args.join(" ");
    for (const flag of [
      "--rm", "--network none", "--read-only", "--tmpfs /tmp:", "--mount type=bind,source=/tmp/w,target=/work,readonly",
      "--user 65534:65534", "--cap-drop ALL", "--security-opt no-new-privileges", "--memory 512m", "--cpus 1", "--pids-limit 256",
    ]) {
      expect(line).toContain(flag);
    }
    // the command replaces the image's entrypoint, and nothing after the image is read by docker itself
    expect(args.slice(args.indexOf("--entrypoint"))).toEqual(["--entrypoint", "node", "node:22", "--test"]);
    expect(line).not.toContain("--privileged");
    expect(line).not.toContain("SEALCOVE");
  });

  test("a timeout removes the container; the output kept is bounded", async () => {
    const slow = fakeDocker(`run) echo started; echo $$ > "$STATE/pid"; exec sleep 30 ;;
rm) echo "$3" >> "$STATE/removed"; kill -9 "$(cat "$STATE/pid")" ;;`);
    const started = Date.now();
    const result = await runSandbox({ dir: slow.state, image: "alpine", command: ["true"], timeoutMs: 500, docker: slow.bin });
    expect(result).toEqual({ exitCode: null, timedOut: true, outputTail: "started\n" });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(readFileSync(join(slow.state, "removed"), "utf8")).toMatch(/^sealcove-test-[0-9a-f]{16}\n/);

    const noisy = fakeDocker(`run) head -c 100000 /dev/zero | tr '\\0' x; echo END >&2; exit 4 ;;`);
    const loud = await runSandbox({ dir: noisy.state, image: "alpine", command: ["true"], timeoutMs: 10_000, docker: noisy.bin });
    expect(loud).toMatchObject({ exitCode: 4, timedOut: false });
    expect(loud.outputTail.length).toBe(OUTPUT_TAIL_BYTES);
    expect(loud.outputTail).toContain("END");
  }, 30_000);

  test("opens the delivery, runs the command on its files, reports and cleans up", async () => {
    const key = generatePrivateKey();
    const account = privateKeyToAccount(key);
    const keys = deriveSealingKeys(await account.signMessage({ message: sealingMessage(account.address) }), account.address);
    const bytes = utf8(JSON.stringify({ v: 1, milestone: 0, notes: "", artifacts: [artifact("run.sh", "echo hi"), artifact("../x")] }));
    const artifactHash = sha256Hex(bytes);
    const box = sealTo(bytes, { pub: keys.x25519.pub, pqPub: keys.pq.publicKey });
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/api/auth/nonce") return Response.json({ nonce: "a1b2c3d4e5f6g7h8" });
        if (path === "/api/auth/verify") return Response.json({ address: account.address, token: "t" });
        return Response.json({
          role: "requester",
          requests: [],
          boxes: [{ kind: "delivery", milestone: 0, hash: sha256Hex(box), box }],
          task: { id: TASK, milestones: [{ index: 0, receipt: { ...RECEIPT, artifactHash } }] },
        });
      },
    });
    const docker = fakeDocker(`version) echo 1 ;;
image) echo sha256:x ;;
run) for a; do case "$a" in type=bind,*) src="\${a#*source=}"; src="\${src%%,*}";; esac; done; echo "$src" > "$STATE/src"; cat "$src"/*; exit 7 ;;`);
    try {
      const env = { SEALCOVE_PRIVATE_KEY: key, SEALCOVE_URL: `http://127.0.0.1:${server.port}`, PATH: `${docker.state}:${process.env.PATH}` };
      const out = await cli(["test", TASK, "0", "--image", "alpine", "--", "sh", "run.sh"], env);
      expect(out.code).toBe(1);
      expect(JSON.parse(out.stdout)).toEqual({
        taskId: TASK,
        milestone: 0,
        artifactHash,
        image: "alpine",
        command: ["sh", "run.sh"],
        exitCode: 7,
        timedOut: false,
        outputTail: "echo hi",
        files: ["run.sh"],
        skipped: [{ name: "../x", reason: "not a safe file name" }],
      });
      expect(out.stdout + out.stderr).not.toContain(key.slice(2));
      expect(existsSync(readFileSync(join(docker.state, "src"), "utf8").trim())).toBe(false);

      const none = await cli(["test", TASK, "0", "--image", "alpine", "--", "true"], { ...env, PATH: tmp() });
      expect(none.code).toBe(2);
      expect(none.stderr).toContain("Docker is required");
    } finally {
      server.stop(true);
    }
  }, 60_000);
});
