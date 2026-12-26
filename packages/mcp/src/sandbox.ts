/**
 * `sealcove-mcp test`: the requester runs a command against a delivery in a throwaway container. The delivery is a
 * stranger's code, so it gets no network, no writable disk but a tmpfs, no root and no capabilities. CLI only, never an
 * MCP tool: a model must not be able to run what a counterparty wrote. Nothing here signs a payment.
 */
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { fromBase64, type DeliveryArtifact } from "@sealcove/core";
import { SealCoveClient } from "@sealcove/sdk";
import { privateKeyToAccount } from "viem/accounts";
import { loadKey, loadRecoveryCode, serverUrl } from "./env.ts";

const USAGE = "usage: sealcove-mcp test <taskId> <milestone> --image IMAGE [--timeout SECONDS] -- COMMAND [ARGS...]";
export const OUTPUT_TAIL_BYTES = 8 * 1024;
const run = promisify(execFile);

export interface Written {
  files: string[];
  skipped: { name: string; reason: string }[];
}

/** Writes the inline artifacts into `dir` under their own names; a name that is not a plain file name is not written. */
export function writeArtifacts(artifacts: DeliveryArtifact[], dir: string): Written {
  const out: Written = { files: [], skipped: [] };
  const taken = new Set<string>();
  for (const a of artifacts) {
    const name = String(a.name);
    if (a.dataB64 === undefined) {
      out.skipped.push({ name, reason: "link only: nothing inline to write" });
      continue;
    }
    if (name === "" || name === "." || name === ".." || /[/\\\x00-\x1f\x7f]/.test(name) || Buffer.byteLength(name) > 200) {
      out.skipped.push({ name, reason: "not a safe file name" });
      continue;
    }
    const ext = extname(name);
    let file = name;
    for (let n = 2; taken.has(file.toLowerCase()); n++) file = `${name.slice(0, name.length - ext.length)}-${n}${ext}`;
    taken.add(file.toLowerCase());
    const path = join(dir, file);
    writeFileSync(path, fromBase64(a.dataB64), { flag: "wx" });
    chmodSync(path, 0o644); // the container user is not the owner
    out.files.push(file);
  }
  return out;
}

export function dockerArgs(o: { name: string; dir: string; image: string; command: string[] }): string[] {
  const [entry, ...rest] = o.command;
  return [
    "run",
    "--rm",
    "--name", o.name,
    "--pull", "never",
    "--network", "none",
    "--read-only",
    "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=256m",
    "--mount", `type=bind,source=${o.dir},target=/work,readonly`,
    "--workdir", "/work",
    "--env", "HOME=/tmp",
    "--user", "65534:65534",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--memory", "512m",
    "--memory-swap", "512m",
    "--cpus", "1",
    "--pids-limit", "256",
    "--log-driver", "none",
    "--entrypoint", entry!,
    o.image,
    ...rest,
  ];
}

export interface SandboxResult {
  /** null when the run was stopped by the timeout. */
  exitCode: number | null;
  timedOut: boolean;
  outputTail: string;
}

export async function runSandbox(o: { dir: string; image: string; command: string[]; timeoutMs: number; docker?: string }): Promise<SandboxResult> {
  const docker = o.docker ?? "docker";
  const name = `sealcove-test-${randomBytes(8).toString("hex")}`;
  const child = spawn(docker, dockerArgs({ name, ...o }), { stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close") as Promise<[number | null]>;

  const chunks: Buffer[] = [];
  let size = 0;
  const keep = (chunk: Buffer) => {
    chunks.push(chunk);
    size += chunk.length;
    while (size - chunks[0]!.length >= OUTPUT_TAIL_BYTES) size -= chunks.shift()!.length;
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);

  // Killing the client would leave the container running: remove the container. One still being created is not there
  // to remove yet, so try again for as long as the client runs.
  const remove = () => run(docker, ["rm", "-f", name], { timeout: 30_000 }).catch(() => {});
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      for (let i = 0; i < 20 && child.exitCode === null && child.signalCode === null; i++) {
        await remove();
        await Promise.race([closed, sleep(500, undefined, { ref: false })]);
      }
      child.kill("SIGKILL");
      await remove();
    })());

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void stop();
  }, o.timeoutMs);
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    void stop();
  };
  process.on("SIGINT", interrupt).on("SIGTERM", interrupt);
  try {
    const [code] = await closed;
    await stopping;
    if (interrupted) throw new Error("interrupted");
    return { exitCode: timedOut ? null : code, timedOut, outputTail: Buffer.concat(chunks).subarray(-OUTPUT_TAIL_BYTES).toString("utf8") };
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", interrupt).off("SIGTERM", interrupt);
  }
}

async function requireDocker(): Promise<void> {
  try {
    await run("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 30_000 });
  } catch (e) {
    const why = (e as NodeJS.ErrnoException).code === "ENOENT" ? "the docker command was not found" : "the Docker daemon did not answer";
    throw new Error(`Docker is required to run a delivery, and ${why}. Install Docker and start it; a delivery is never run outside a container.`);
  }
}

/** Fetched before the run, so the download does not count against the timeout. */
async function pullImage(image: string): Promise<void> {
  try {
    await run("docker", ["image", "inspect", "--format", "{{.Id}}", image]);
  } catch {
    console.error(`pulling ${image} …`);
    await run("docker", ["pull", "--quiet", image], { maxBuffer: 1024 * 1024 });
  }
}

export async function testCommand(args: string[]): Promise<number> {
  const split = args.indexOf("--");
  const command = split === -1 ? [] : args.slice(split + 1);
  const { values, positionals } = parseArgs({
    args: split === -1 ? args : args.slice(0, split),
    allowPositionals: true,
    options: { image: { type: "string" }, timeout: { type: "string" } },
  });
  const [taskId, index, ...extra] = positionals;
  const { image } = values;
  const seconds = Number(values.timeout ?? 300);
  if (!taskId || !index || !/^\d{1,3}$/.test(index) || extra.length || !image || image.startsWith("-") || !command[0]) throw new Error(USAGE);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86_400) throw new Error("--timeout is a whole number of seconds, 1 to 86400");
  const milestone = Number(index);
  await requireDocker();

  // opening signs no money, so the server's own config is enough
  const client = new SealCoveClient({
    baseUrl: serverUrl(),
    account: privateKeyToAccount(loadKey()),
    recoveryCode: loadRecoveryCode(),
    trustServerConfig: true,
  });
  const opened = (await client.openDeliveries(taskId)).find((d) => d.milestone === milestone && d.current);
  if (!opened) throw new Error(`milestone ${milestone} of task ${taskId} has no delivery`);

  // the outer directory is private to this user; only the inner one is mounted, readable by the container user
  const root = mkdtempSync(join(tmpdir(), "sealcove-test-"));
  try {
    const work = join(root, "work");
    mkdirSync(work);
    chmodSync(work, 0o755);
    const { files, skipped } = writeArtifacts(opened.delivery.artifacts, work);
    if (!files.length) {
      const why = skipped.map((s) => `${JSON.stringify(s.name)} (${s.reason})`).join(", ");
      throw new Error(`the delivery has no file to test${why ? `; skipped: ${why}` : ""}`);
    }
    await pullImage(image);
    const result = await runSandbox({ dir: work, image, command, timeoutMs: seconds * 1000 });
    console.log(
      JSON.stringify({ taskId, milestone, artifactHash: opened.artifactHash, image, command, ...result, files, skipped }, null, 2),
    );
    return result.exitCode === 0 ? 0 : 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
