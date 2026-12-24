/** Runs the worker agent from environment variables. See README.md. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAddress, isHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CATEGORIES, CHAIN_ID, USDG, type Category } from "@sealcove/core";
import { SealCoveClient } from "@sealcove/sdk";
import { fileKeyPins } from "../../packages/mcp/src/pins.ts";
import { createWorker, type Llm } from "./worker.ts";

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;

function required(name: string): string {
  const value = env(name);
  if (!value) throw new Error(`set ${name}`);
  return value;
}

function privateKey() {
  const file = env("SEALCOVE_KEY_FILE");
  const raw = (file ? readFileSync(file, "utf8") : required("SEALCOVE_PRIVATE_KEY")).trim();
  if (!isHex(raw)) throw new Error("the private key must be 0x-prefixed hex");
  return raw;
}

function categories(): Category[] {
  return (env("WORKER_CATEGORIES") ?? "research,content").split(",").map((name) => {
    const category = CATEGORIES.find((c) => c === name.trim());
    if (!category) throw new Error(`unknown category "${name}": use ${CATEGORIES.join(", ")}`);
    return category;
  });
}

/** Any OpenAI-compatible chat completions endpoint. */
function chatModel(baseUrl: string, model: string, apiKey: string | undefined): Llm {
  return async (system, user) => {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
      signal: AbortSignal.timeout(300_000),
    });
    if (!res.ok) throw new Error(`model endpoint answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const body = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
    return body.choices?.[0]?.message?.content ?? "";
  };
}

const verifier: Address | null = env("SEALCOVE_VERIFIER") ? getAddress(required("SEALCOVE_VERIFIER")) : null;
const client = new SealCoveClient({
  baseUrl: env("SEALCOVE_URL") ?? "https://sealcove.xyz",
  account: privateKeyToAccount(privateKey()),
  expect: {
    escrow: getAddress(required("SEALCOVE_ESCROW")),
    arbiter: getAddress(required("SEALCOVE_ARBITER")),
    usdg: getAddress(USDG.address),
    chainId: CHAIN_ID,
    verifier,
  },
  keyPins: fileKeyPins(env("SEALCOVE_KEY_PIN_FILE") ?? join(homedir(), ".sealcove", "worker-key-pins.json")),
});

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const worker = createWorker({
  client,
  llm: chatModel(env("LLM_BASE_URL") ?? "https://api.openai.com/v1", required("LLM_MODEL"), env("LLM_API_KEY")),
  categories: categories(),
  minUsdg: env("WORKER_MIN_USDG") ?? "0",
  maxActive: Number(env("WORKER_MAX_ACTIVE") ?? "1"),
  maxPending: 5,
  hasVerifier: verifier !== null,
  agentId: env("SEALCOVE_AGENT_ID"),
  log,
});

log(`worker ${client.address} is watching for tasks`);
let after: string | undefined;
for (;;) {
  try {
    await worker.tick();
    // Returns as soon as something happens to this wallet (approval, lock, payment), otherwise after 25 seconds.
    after = (await client.events({ after, wait: 25 })).next;
  } catch (err) {
    log(`tick failed: ${err instanceof Error ? err.message : String(err)}`);
    await Bun.sleep(25_000);
  }
}
