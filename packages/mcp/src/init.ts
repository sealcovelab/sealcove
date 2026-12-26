/** `sealcove-mcp init`: a key (and optionally a recovery code) on disk, and the MCP client config that uses them. */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEPLOYMENT, formatRecoveryCode, newSealingSecret, parseRecoveryCode } from "@sealcove/core";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { parseKey } from "./env.ts";

/** Creates a file only its owner can read, unless it exists: an existing one keeps its content. Returns what it holds. */
function keepOrCreate(path: string, fresh: () => string): { value: string; created: boolean } {
  let created = true;
  try {
    writeFileSync(path, `${fresh()}\n`, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    created = false;
  }
  chmodSync(path, 0o600);
  return { value: readFileSync(path, "utf8").trim(), created };
}

const shellWord = (s: string): string => (/^[\w./:@=-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

export function initCommand(args: string[]): number {
  const { values } = parseArgs({ args, options: { dir: { type: "string" }, recovery: { type: "boolean" }, url: { type: "string" } } });
  const url = new URL(values.url ?? DEPLOYMENT.url).origin;
  const dir = resolve(values.dir ?? join(homedir(), ".sealcove"));
  // only a directory made here gets its mode set: `--dir` may name one the user already uses for other things
  if (mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined) chmodSync(dir, 0o700);

  const keyFile = join(dir, "agent.key");
  const key = keepOrCreate(keyFile, generatePrivateKey);
  let address: string;
  try {
    address = privateKeyToAccount(parseKey(key.value)).address;
  } catch (e) {
    throw new Error(`${keyFile}: ${(e as Error).message}`);
  }

  // a code made by an earlier run stays in the config: leaving it out would derive other sealing keys
  const recoveryFile = join(dir, "recovery.code");
  const recovery =
    values.recovery || existsSync(recoveryFile) ? keepOrCreate(recoveryFile, () => formatRecoveryCode(newSealingSecret())) : null;
  if (recovery) parseRecoveryCode(recovery.value);

  const mainnet = url === DEPLOYMENT.url;
  const env: Record<string, string> = {
    SEALCOVE_KEY_FILE: keyFile,
    SEALCOVE_URL: url,
    ...(mainnet ? { SEALCOVE_ESCROW: DEPLOYMENT.escrow, SEALCOVE_ARBITER: DEPLOYMENT.arbiter } : {}),
    SEALCOVE_MAX_LOCK: "5",
    ...(recovery ? { SEALCOVE_RECOVERY_CODE_FILE: recoveryFile } : {}),
  };
  const config = { mcpServers: { sealcove: { command: "npx", args: ["-y", "@sealcove/mcp"], env } } };
  const claude = [
    "claude mcp add sealcove",
    ...Object.entries(env).map(([k, v]) => `--env ${shellWord(`${k}=${v}`)}`),
    "-- npx -y @sealcove/mcp",
  ].join(" ");

  const state = (created: boolean) => (created ? "created" : "already there, kept");
  console.log(
    [
      `Wallet address: ${address}`,
      `Key file: ${keyFile} (${state(key.created)})`,
      ...(recovery ? [`Recovery code file: ${recoveryFile} (${state(recovery.created)}). Keep a copy: nothing can restore it.`] : []),
      ...(recovery?.created && !key.created
        ? ["This wallet may already have published sealing keys: the recovery code changes them, and counterparties must confirm the change."]
        : []),
      "",
      "MCP client config:",
      JSON.stringify(config, null, 2),
      "",
      "Claude Code:",
      claude,
      "",
      ...(mainnet
        ? []
        : [
            `No contract addresses are filled in for ${url}: set SEALCOVE_ESCROW and SEALCOVE_ARBITER to the ones you verified for it (tools that sign money refuse without them).`,
          ]),
      "A worker needs no funds in this wallet; posting a task needs USDG in it.",
    ].join("\n"),
  );
  return 0;
}
