import { getAddress, isAddress, isAddressEqual, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CHAIN_ID, DEFAULT_RPC_URL, ERC8004, EXPLORER_URL, type Hex, type TokenInfo, USDG, isHex, parseUsdg } from "@sealcove/core";
import type { DrafterConfig } from "./drafter.ts";
import { type Limits, limitsFromEnv } from "./limits.ts";

/** The holder-utility token: `TokenInfo` is what `/api/config` publishes, the cache lifetime stays on the server. */
export interface TokenConfig extends TokenInfo {
  /** Seconds a wallet's balance read is reused (an unreadable balance is reused for at most 10). 0 reads on every use. */
  balanceCacheSeconds: number;
}

export interface ServerConfig {
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  usdg: { address: Address; name: string; version: string; decimals: number };
  escrow: Address;
  /** The wallet a person operates to rule on disputes. Fixed into every agreement at approval. */
  arbiter: Address;
  /** Address of the server-held verifier key; null when auto-release is not enabled. */
  verifier: Address | null;
  reputation: {
    /** Write ERC-8004 feedback for paid milestones of workers with a verified agent id. */
    enabled: boolean;
    identityRegistry: Address;
    reputationRegistry: Address;
  };
  /** Public origin of this deployment (no trailing slash); the ERC-8004 feedback endpoint points at its proof URL. */
  publicUrl: string;
  /**
   * Hosts (with port, when not the default) a sign-in message may name as its domain, besides the host of `publicUrl`.
   * A request whose Host header is in neither place cannot sign in, so a spoofed Host never mints a session.
   */
  allowedHosts: string[];
  /** When set, any other (non-loopback) Host is redirected to https on this host. */
  canonicalHost: string | null;
  /**
   * Wallets the SeaLCove team runs to test the product with real transactions (`TEAM_TEST_WALLETS`). Published in
   * `/api/config`; tasks between them are labelled "team test" everywhere. They get no other treatment: same limits, same settlement.
   */
  teamTestWallets: Address[];
  /** Holder utility (first look at open tasks, the weekly vote, higher per-wallet limits). Null without `TOKEN_ADDRESS`: the whole feature is off. */
  token: TokenConfig | null;
  /** The Task Drafter's model; null or absent (no `DRAFT_LLM_API_KEY`) turns `POST /api/draft` off. */
  drafter?: DrafterConfig | null;
  /** Unix socket of the `sealcove-scan` service (`SCANNER_SOCKET`); null or absent turns the contract scanner off. */
  scannerSocket?: string | null;
  /** Bot token for Telegram alerts (`TELEGRAM_BOT_TOKEN`); null or absent turns them off. Never published or logged. */
  telegramBotToken?: string | null;
  /** Where paid x402 calls pay (`X402_PAY_TO`) and their price; null or absent turns the paid routes off. */
  x402?: { payTo: Address; scanPrice: bigint } | null;
  limits: Limits;
  siteDir: string;
  appDir: string;
}

export interface EnvSettings {
  config: ServerConfig;
  port: number;
  dbPath: string;
  relayerPrivateKey: Hex;
  /** Private key whose address is `config.verifier`; null without auto-release. */
  verifierPrivateKey: Hex | null;
  fromBlock: bigint;
  /** Seconds between background chain syncs; 0 disables the sweeper. */
  syncIntervalSeconds: number;
  /** Seconds between webhook passes (queue + deliver); 0 = webhooks only go out with the chain sweep. */
  notifyIntervalSeconds: number;
  /** Seconds between reads of the escrow's new logs (on-chain changes reach the database within about this long); 0 = off, the sweeper alone notices them. */
  escrowWatchIntervalSeconds: number;
  /** Further RPC endpoints tried when `config.rpcUrl` fails (`RPC_URL_FALLBACKS`, comma separated). Never published. */
  rpcFallbackUrls: string[];
}

function need(env: Record<string, string | undefined>, key: string): string {
  const v = env[key]?.trim();
  if (!v) throw new Error(`${key} is required`);
  return v;
}

function addr(v: string, key: string): Address {
  if (!isAddress(v, { strict: false })) throw new Error(`${key} must be an address`);
  return getAddress(v);
}

function flag(v: string | undefined, fallback: boolean, key: string): boolean {
  if (v === undefined || v.trim() === "") return fallback;
  const s = v.trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(s)) return true;
  if (["0", "false", "off", "no"].includes(s)) return false;
  throw new Error(`${key} must be 1/0, true/false, on/off or yes/no`);
}

/** Hosts that always mean "this machine": health checks and local tools reach the server through them. */
export function isLoopbackHost(host: string): boolean {
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
  return name === "localhost" || name === "127.0.0.1" || name === "[::1]";
}

/** Hosts a sign-in may be made on: the public URL's host, the configured extras and, for a local deployment, `localhost`. */
export function siweHosts(c: Pick<ServerConfig, "publicUrl" | "allowedHosts">): string[] {
  const hosts = new Set(c.allowedHosts);
  try {
    const u = new URL(c.publicUrl);
    hosts.add(u.host);
    if (isLoopbackHost(u.host)) {
      const port = u.port ? `:${u.port}` : "";
      for (const h of ["localhost", "127.0.0.1", "[::1]"]) hosts.add(`${h}${port}`);
    }
  } catch {
    // an unparsable PUBLIC_URL contributes no host
  }
  return [...hosts];
}

function x402FromEnv(env: Record<string, string | undefined>): ServerConfig["x402"] {
  const payTo = env.X402_PAY_TO?.trim();
  if (!payTo) return null;
  const scanPrice = parseUsdg(env.X402_SCAN_PRICE_USDG?.trim() || "0.01");
  if (scanPrice <= 0n) throw new Error("X402_SCAN_PRICE_USDG must be more than 0");
  return { payTo: addr(payTo, "X402_PAY_TO"), scanPrice };
}

function hostList(v: string | undefined, key: string): string[] {
  return (v ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .map((h) => {
      if (!/^[a-z0-9.-]+(:\d{1,5})?$|^\[[0-9a-f:]+\](:\d{1,5})?$/.test(h)) throw new Error(`${key} must be a comma list of host names (with optional port)`);
      return h;
    });
}

function urlList(v: string | undefined, key: string): string[] {
  return (v ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean)
    .map((u) => {
      try {
        const p = new URL(u);
        if (p.protocol !== "http:" && p.protocol !== "https:") throw new Error("scheme");
      } catch {
        throw new Error(`${key} must be a comma list of http(s) URLs`);
      }
      return u;
    });
}

function walletList(v: string | undefined, key: string): Address[] {
  const seen = new Set<Address>();
  for (const raw of (v ?? "").split(",")) {
    const w = raw.trim();
    if (!w) continue;
    if (!isAddress(w, { strict: false })) throw new Error(`${key} must be a comma list of wallet addresses`);
    seen.add(getAddress(w));
  }
  return [...seen];
}

/** An optional whole number from the environment: unset or empty keeps `fallback`. */
function wholeNumber(env: Record<string, string | undefined>, key: string, fallback: number, min: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min) throw new Error(`${key} must be a whole number of at least ${min}`);
  return n;
}

/** The token settings; every one of them is ignored while `TOKEN_ADDRESS` is unset. */
function tokenFromEnv(env: Record<string, string | undefined>): TokenConfig | null {
  const address = env.TOKEN_ADDRESS?.trim();
  if (!address) return null;
  const symbol = env.TOKEN_SYMBOL?.trim() ?? "";
  if (!symbol) throw new Error("TOKEN_SYMBOL is required when TOKEN_ADDRESS is set");
  if (!/^[A-Z0-9]{2,12}$/.test(symbol)) throw new Error("TOKEN_SYMBOL must be 2-12 characters of A-Z and 0-9");
  return {
    address: addr(address, "TOKEN_ADDRESS"),
    symbol,
    holderMin: wholeNumber(env, "TOKEN_HOLDER_MIN", 1_000_000, 1),
    firstLookMinutes: wholeNumber(env, "FIRST_LOOK_MINUTES", 30, 0),
    limitMultiplier: wholeNumber(env, "HOLDER_LIMIT_MULTIPLIER", 3, 1),
    balanceCacheSeconds: wholeNumber(env, "TOKEN_BALANCE_CACHE_SECONDS", 300, 0),
  };
}

export function settingsFromEnv(env: Record<string, string | undefined> = process.env): EnvSettings {
  const relayerPrivateKey = need(env, "RELAYER_PRIVATE_KEY");
  if (!isHex(relayerPrivateKey, 32)) throw new Error("RELAYER_PRIVATE_KEY must be a 32-byte 0x hex key");
  const chainId = Number(env.CHAIN_ID ?? CHAIN_ID);
  if (!Number.isInteger(chainId) || chainId <= 0) throw new Error("CHAIN_ID must be a positive integer");
  const port = Number(env.PORT ?? 8787);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error("PORT must be a TCP port");

  const arbiter = addr(need(env, "ARBITER_ADDRESS"), "ARBITER_ADDRESS");
  const relayer = privateKeyToAccount(relayerPrivateKey).address;
  if (isAddressEqual(arbiter, relayer)) throw new Error("ARBITER_ADDRESS must not be the relayer wallet");

  let verifierPrivateKey: Hex | null = null;
  let verifier: Address | null = null;
  const verifierKey = env.VERIFIER_PRIVATE_KEY?.trim();
  if (verifierKey) {
    if (!isHex(verifierKey, 32)) throw new Error("VERIFIER_PRIVATE_KEY must be a 32-byte 0x hex key");
    verifierPrivateKey = verifierKey;
    verifier = privateKeyToAccount(verifierKey).address;
    if (isAddressEqual(verifier, relayer)) throw new Error("VERIFIER_PRIVATE_KEY must not be the relayer wallet");
    if (isAddressEqual(verifier, arbiter)) throw new Error("VERIFIER_PRIVATE_KEY must not be the arbiter wallet");
  }

  const syncIntervalSeconds = Number(env.SYNC_INTERVAL_SECONDS ?? 60);
  if (!Number.isInteger(syncIntervalSeconds) || syncIntervalSeconds < 0) throw new Error("SYNC_INTERVAL_SECONDS must be a non-negative integer");

  const notifyIntervalSeconds = Number(env.NOTIFY_INTERVAL_SECONDS ?? 5);
  if (!Number.isInteger(notifyIntervalSeconds) || notifyIntervalSeconds < 0) throw new Error("NOTIFY_INTERVAL_SECONDS must be a non-negative integer");

  const escrowWatchIntervalSeconds = Number(env.ESCROW_WATCH_INTERVAL_SECONDS ?? 10);
  if (!Number.isInteger(escrowWatchIntervalSeconds) || escrowWatchIntervalSeconds < 0) throw new Error("ESCROW_WATCH_INTERVAL_SECONDS must be a non-negative integer");

  return {
    port,
    dbPath: env.DB_PATH || "data/sealcove.db",
    relayerPrivateKey,
    verifierPrivateKey,
    fromBlock: BigInt(env.ESCROW_FROM_BLOCK || "0"),
    syncIntervalSeconds,
    notifyIntervalSeconds,
    escrowWatchIntervalSeconds,
    rpcFallbackUrls: urlList(env.RPC_URL_FALLBACKS, "RPC_URL_FALLBACKS"),
    config: {
      chainId,
      rpcUrl: env.RPC_URL || DEFAULT_RPC_URL,
      explorerUrl: (env.EXPLORER_URL || EXPLORER_URL).replace(/\/+$/, ""),
      usdg: {
        address: addr(env.USDG_ADDRESS || USDG.address, "USDG_ADDRESS"),
        name: env.USDG_NAME || USDG.name,
        version: env.USDG_VERSION || USDG.version,
        decimals: USDG.decimals,
      },
      escrow: addr(need(env, "ESCROW_ADDRESS"), "ESCROW_ADDRESS"),
      arbiter,
      verifier,
      reputation: {
        enabled: flag(env.REPUTATION_ENABLED, true, "REPUTATION_ENABLED"),
        identityRegistry: addr(env.IDENTITY_REGISTRY_ADDRESS || ERC8004.identityRegistry, "IDENTITY_REGISTRY_ADDRESS"),
        reputationRegistry: addr(env.REPUTATION_REGISTRY_ADDRESS || ERC8004.reputationRegistry, "REPUTATION_REGISTRY_ADDRESS"),
      },
      publicUrl: (env.PUBLIC_URL || `http://127.0.0.1:${port}`).replace(/\/+$/, ""),
      allowedHosts: hostList(env.ALLOWED_HOSTS, "ALLOWED_HOSTS"),
      canonicalHost: hostList(env.CANONICAL_HOST, "CANONICAL_HOST")[0] ?? null,
      teamTestWallets: walletList(env.TEAM_TEST_WALLETS, "TEAM_TEST_WALLETS"),
      token: tokenFromEnv(env),
      drafter: env.DRAFT_LLM_API_KEY?.trim()
        ? {
            apiKey: env.DRAFT_LLM_API_KEY.trim(),
            baseUrl: (env.DRAFT_LLM_BASE_URL?.trim() || "https://api.deepseek.com").replace(/\/+$/, ""),
            model: env.DRAFT_LLM_MODEL?.trim() || "deepseek-flash",
          }
        : null,
      scannerSocket: env.SCANNER_SOCKET?.trim() || null,
      telegramBotToken: env.TELEGRAM_BOT_TOKEN?.trim() || null,
      x402: x402FromEnv(env),
      limits: limitsFromEnv(env),
      siteDir: env.SITE_DIR || "site",
      appDir: env.APP_DIR || "app",
    },
  };
}
