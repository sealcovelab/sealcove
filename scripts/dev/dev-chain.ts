/**
 * Local dev chain: anvil (chain id 4663) + MockUSDG + SealCoveEscrow v2.1 (cap 50 USDG; owner #0, arbiter #6 and verifier #7 are three different wallets, the contract refuses owner == arbiter)
 * + mock ERC-8004 identity/reputation registries (dev only; mainnet uses the real ones).
 *
 *   bun scripts/dev/dev-chain.ts          # deploys, writes .env.dev, keeps anvil running until Ctrl-C
 *
 * Importable: `startDevChain({ port })` for scripts/dev/e2e.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Abi, type Address, type Hex, createPublicClient, createWalletClient, getAddress, http, toHex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { CHAIN_ID, USDG, robinhoodChain } from "@sealcove/core";

const ROOT = resolve(import.meta.dir, "..", "..");
const CONTRACTS = join(ROOT, "contracts");
const ANVIL_MNEMONIC = "test test test test test test test test test test test junk";
const MINT = 1000n * 10n ** 6n;
const CAP = 50n * 10n ** 6n;
const ARBITER_INDEX = 6;
const VERIFIER_INDEX = 7;
const WORKER_INDEX = 2;

export interface DevChainOptions {
  port?: number;
  /** Write the API env to this file (relative to repo root unless absolute). Omit to skip writing. */
  envPath?: string;
}

/** An anvil wallet exposed to callers. */
export interface DevAccount {
  address: Address;
  key: Hex;
}

export interface DevChain {
  rpcUrl: string;
  escrow: Address;
  usdg: Address;
  /** Mock ERC-8004 registries (the same ABI as the real ones on Robinhood Chain). */
  identityRegistry: Address;
  reputationRegistry: Address;
  /**
   * Anvil private keys: [0] deployer/owner, [1] demo requester, [2] demo worker, [3..5] spare funded wallets,
   * [6] arbiter, [7] verifier, [9] relayer.
   */
  keys: Hex[];
  /** The escrow's owner (anvil #0; in production a dedicated cold wallet). Never the arbiter: the contract refuses that. */
  owner: DevAccount;
  /** The escrow's arbiter (a wallet a person operates; never requester or worker in the demos). */
  arbiter: DevAccount;
  /** The escrow's verifier: the server signs auto-release attestations with this key. */
  verifier: DevAccount;
  /** ERC-8004 agent id (decimal string) registered by the demo worker wallet (#2) in the mock identity registry. */
  workerAgentId: string;
  /** API env (same content as .env.dev). */
  env: Record<string, string>;
  /** Resolves with anvil's exit code when it stops. */
  exited: Promise<number>;
  stop(): Promise<void>;
}

export const anvilKey = (index: number): Hex =>
  toHex(mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }).getHdKey().privateKey!);

function artifact(name: string, file: string = name): { abi: Abi; bytecode: Hex } {
  const path = join(CONTRACTS, "out", `${file}.sol`, `${name}.json`);
  const json = require(path) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

function ensureBuilt(): void {
  const needed = [
    ["MockUSDG", "MockUSDG"],
    ["SealCoveEscrow", "SealCoveEscrow"],
    ["MockERC8004", "MockIdentityRegistry"],
    ["MockERC8004", "MockReputationRegistry"],
  ].map(([file, name]) => join(CONTRACTS, "out", `${file}.sol`, `${name}.json`));
  if (needed.every((p) => existsSync(p))) return;
  console.log("[dev-chain] contracts/out missing, running forge build…");
  const r = Bun.spawnSync(["forge", "build"], { cwd: CONTRACTS, stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) throw new Error(`forge build failed (exit ${r.exitCode})`);
}

async function waitForRpc(rpcUrl: string, anvil: Bun.Subprocess, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (anvil.exitCode !== null) throw new Error(`anvil exited early (code ${anvil.exitCode}); is the port in use?`);
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      const body = (await res.json()) as { result?: string };
      if (body.result && Number(body.result) === CHAIN_ID) return;
    } catch {
      // not listening yet
    }
    await Bun.sleep(100);
  }
  throw new Error(`anvil RPC ${rpcUrl} not ready after ${timeoutMs}ms`);
}

export async function startDevChain(opts: DevChainOptions = {}): Promise<DevChain> {
  const port = opts.port ?? Number(process.env.ANVIL_PORT ?? 8545);
  const rpcUrl = `http://127.0.0.1:${port}`;
  ensureBuilt();

  const anvil = Bun.spawn(["anvil", "--chain-id", String(CHAIN_ID), "--port", String(port), "--silent"], {
    stdout: "inherit",
    stderr: "inherit",
  });
  const stop = async () => {
    if (anvil.exitCode !== null) return;
    anvil.kill("SIGTERM");
    await anvil.exited;
  };

  try {
    await waitForRpc(rpcUrl, anvil);

    const chain = robinhoodChain(rpcUrl);
    const keys = Array.from({ length: 10 }, (_, i) => anvilKey(i));
    const deployer = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 0 });
    const pub = createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: 50 });
    const wallet = createWalletClient({ chain, transport: http(rpcUrl), account: deployer });

    const deploy = async (name: string, args: readonly unknown[], file: string = name): Promise<Address> => {
      const { abi, bytecode } = artifact(name, file);
      const hash = await wallet.deployContract({ abi, bytecode, args });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success" || !receipt.contractAddress) throw new Error(`${name} deploy failed`);
      return getAddress(receipt.contractAddress);
    };

    const owner: DevAccount = { address: deployer.address, key: keys[0]! };
    const arbiter: DevAccount = { address: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: ARBITER_INDEX }).address, key: keys[ARBITER_INDEX]! };
    const verifier: DevAccount = { address: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: VERIFIER_INDEX }).address, key: keys[VERIFIER_INDEX]! };

    const usdg = await deploy("MockUSDG", []);
    const escrow = await deploy("SealCoveEscrow", [usdg, CAP, owner.address, arbiter.address, verifier.address]);
    const identityRegistry = await deploy("MockIdentityRegistry", [], "MockERC8004");
    const reputationRegistry = await deploy("MockReputationRegistry", [identityRegistry], "MockERC8004");

    // The demo worker registers one agent id, so the reputation path can be exercised end to end.
    const worker = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: WORKER_INDEX });
    const workerWallet = createWalletClient({ chain, transport: http(rpcUrl), account: worker });
    const identityAbi = artifact("MockIdentityRegistry", "MockERC8004").abi;
    const registration = await pub.simulateContract({ account: worker, address: identityRegistry, abi: identityAbi, functionName: "register" });
    const registered = await pub.waitForTransactionReceipt({ hash: await workerWallet.writeContract(registration.request) });
    if (registered.status !== "success") throw new Error("agent registration failed");
    const workerAgentId = String(registration.result);

    const usdgAbi = artifact("MockUSDG").abi;
    const mints: Hex[] = [];
    for (let i = 0; i <= 5; i++) {
      const to = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: i }).address;
      mints.push(await wallet.writeContract({ address: usdg, abi: usdgAbi, functionName: "mint", args: [to, MINT] }));
    }
    for (const r of await Promise.all(mints.map((hash) => pub.waitForTransactionReceipt({ hash })))) {
      if (r.status !== "success") throw new Error("USDG mint failed");
    }

    const env: Record<string, string> = {
      PORT: "8787",
      DB_PATH: "data/dev.db",
      RPC_URL: rpcUrl,
      CHAIN_ID: String(CHAIN_ID),
      ESCROW_ADDRESS: escrow,
      USDG_ADDRESS: usdg,
      USDG_NAME: USDG.name,
      USDG_VERSION: USDG.version,
      RELAYER_PRIVATE_KEY: keys[9]!,
      ARBITER_ADDRESS: arbiter.address,
      VERIFIER_PRIVATE_KEY: verifier.key,
      IDENTITY_REGISTRY_ADDRESS: identityRegistry,
      REPUTATION_REGISTRY_ADDRESS: reputationRegistry,
      DEMO_REQUESTER_KEY: keys[1]!,
      DEMO_WORKER_KEY: keys[2]!,
      DEMO_ARBITER_KEY: arbiter.key,
      DEMO_WORKER_AGENT_ID: workerAgentId,
    };
    if (opts.envPath) {
      const path = resolve(ROOT, opts.envPath);
      const body = Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n");
      await Bun.write(path, `# generated by scripts/dev/dev-chain.ts — local anvil only, never use these keys elsewhere\n${body}\n`);
    }

    return {
      rpcUrl,
      escrow,
      usdg,
      identityRegistry,
      reputationRegistry,
      keys,
      owner,
      arbiter,
      verifier,
      workerAgentId,
      env,
      exited: anvil.exited,
      stop,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}

if (import.meta.main) {
  const chain = await startDevChain({ envPath: ".env.dev" });
  const addr = (i: number) => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: i }).address;
  console.log(`SeaLCove dev chain (anvil, chain id ${CHAIN_ID})
  RPC_URL         ${chain.rpcUrl}
  USDG (mock)     ${chain.usdg}
  SealCoveEscrow  ${chain.escrow}   cap 50 USDG, owner (#0) ${chain.owner.address}
  arbiter  (#6)   ${chain.arbiter.address}
  verifier (#7)   ${chain.verifier.address}   (the API signs auto-release attestations with it)
  ERC-8004 mocks  identity ${chain.identityRegistry}, reputation ${chain.reputationRegistry}
  relayer  (#9)   ${addr(9)}
  requester (#1)  ${addr(1)}
  worker   (#2)   ${addr(2)}   ERC-8004 agent id ${chain.workerAgentId}
  minted 1000 USDG to anvil accounts #0..#5
  wrote .env.dev — start the API with: bun run dev:api
Ctrl-C to stop.`);

  let stopping = false;
  const shutdown = async (sig: string) => {
    stopping = true;
    console.log(`\n[dev-chain] ${sig}, stopping anvil`);
    await chain.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  const code = await chain.exited;
  if (stopping) await new Promise(() => {}); // shutdown() exits
  console.error(`[dev-chain] anvil exited (code ${code})`);
  process.exit(code || 1);
}
