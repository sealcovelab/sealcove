import { type Address } from "viem";
import type { EscrowChain } from "./chain.ts";
import type { ServerConfig } from "./config.ts";
import { holderLimits, type Limits } from "./limits.ts";
import { roleOf, type Deps, type TaskRow } from "./model.ts";

/** An unreadable balance (or `decimals`) is reused for this long at most, so an RPC outage costs one read per wallet per interval, not one per request. */
const UNREADABLE_SECONDS = 10;
const MAX_CACHED_WALLETS = 20_000;
/** Balance reads in flight at once while a vote closes. */
const CLOSE_READS = 16;

/** `unreadable` is never a holder: perks are denied and votes answer 503. */
export type HolderStatus = "holder" | "not-holder" | "unreadable";

export interface Holders {
  /** Holder status of `wallet`, from a balance read at most `TOKEN_BALANCE_CACHE_SECONDS` old. Always `not-holder` while the feature is off. */
  status(wallet: Address): Promise<HolderStatus>;
  /** True only for a wallet that provably holds `TOKEN_HOLDER_MIN`: anonymous visitors, unreadable balances and a missing token are all false. */
  isHolder(wallet: Address | null): Promise<boolean>;
  /** The write limits that apply to `wallet`: the configured ones, multiplied by `HOLDER_LIMIT_MULTIPLIER` for holders. */
  limitsFor(wallet: Address | null): Promise<Limits>;
  /** Balances right now, never from the cache (the vote tally). Null when `decimals` or any single balance cannot be read. */
  readAll(wallets: Address[]): Promise<{ decimals: number; balances: Map<Address, bigint> } | null>;
}

export function createHolders(chain: EscrowChain, config: ServerConfig, now: () => number): Holders {
  const token = config.token;
  const cache = new Map<Address, { until: number; balance: bigint | null }>();
  const inflight = new Map<Address, Promise<bigint | null>>();
  let decimals: number | null = null;
  let decimalsRetryAt = 0;
  const boosted = token ? holderLimits(config.limits, token.limitMultiplier) : config.limits;

  /** The token's `decimals()`, read once: a token's decimals never change. Throws while it cannot be read. */
  async function readDecimals(): Promise<number> {
    if (decimals !== null) return decimals;
    if (now() < decimalsRetryAt) throw new Error("token decimals unreadable");
    try {
      decimals = await chain.tokenDecimals(token!.address);
      return decimals;
    } catch (e) {
      decimalsRetryAt = now() + Math.min(token!.balanceCacheSeconds, UNREADABLE_SECONDS);
      throw e;
    }
  }

  function balance(wallet: Address): Promise<bigint | null> {
    const hit = cache.get(wallet);
    if (hit && now() < hit.until) return Promise.resolve(hit.balance);
    let read = inflight.get(wallet);
    if (!read) {
      read = chain.tokenBalance(token!.address, wallet).then(
        (b) => remember(wallet, b, token!.balanceCacheSeconds),
        () => remember(wallet, null, Math.min(token!.balanceCacheSeconds, UNREADABLE_SECONDS)),
      );
      inflight.set(wallet, read);
      void read.finally(() => inflight.delete(wallet));
    }
    return read;
  }

  function remember(wallet: Address, b: bigint | null, seconds: number): bigint | null {
    if (cache.size >= MAX_CACHED_WALLETS) {
      for (const [k, v] of cache) if (now() >= v.until) cache.delete(k);
      // Still full of live entries: drop the oldest half rather than grow without bound.
      let drop = cache.size - MAX_CACHED_WALLETS / 2;
      for (const k of cache.keys()) {
        if (drop-- <= 0) break;
        cache.delete(k);
      }
    }
    if (seconds > 0) cache.set(wallet, { until: now() + seconds, balance: b });
    return b;
  }

  async function status(wallet: Address): Promise<HolderStatus> {
    if (!token) return "not-holder";
    let dec: number;
    try {
      dec = await readDecimals();
    } catch {
      return "unreadable";
    }
    const have = await balance(wallet);
    if (have === null) return "unreadable";
    return have >= BigInt(token.holderMin) * 10n ** BigInt(dec) ? "holder" : "not-holder";
  }

  const isHolder = async (wallet: Address | null): Promise<boolean> => wallet !== null && (await status(wallet)) === "holder";

  return {
    status,
    isHolder,
    async limitsFor(wallet) {
      return (await isHolder(wallet)) ? boosted : config.limits;
    },
    async readAll(wallets) {
      if (!token) return null;
      let dec: number;
      try {
        dec = await readDecimals();
      } catch {
        return null;
      }
      const balances = new Map<Address, bigint>();
      for (let i = 0; i < wallets.length; i += CLOSE_READS) {
        const batch = wallets.slice(i, i + CLOSE_READS);
        try {
          const got = await Promise.all(batch.map((w) => chain.tokenBalance(token.address, w)));
          batch.forEach((w, j) => balances.set(w, got[j]!));
        } catch {
          return null;
        }
      }
      return { decimals: dec, balances };
    },
  };
}

/**
 * True while `me` may not see this task: it is open, still inside its first-look window, and the viewer is neither one of
 * its parties nor a holder. Callers answer exactly as for a task that does not exist, so nothing about it leaks.
 */
export async function hiddenByFirstLook(d: Deps, me: Address | null, t: TaskRow): Promise<boolean> {
  const token = d.config.token;
  if (!token || t.state !== "open" || d.now() >= t.created_at + token.firstLookMinutes * 60) return false;
  if (roleOf(d, t, me) !== "viewer") return false;
  return !(await d.holders.isHolder(me));
}
