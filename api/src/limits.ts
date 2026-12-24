import { isIP } from "node:net";
import { HttpError } from "./http.ts";

/** Quotas and rate limits, all tunable from the environment (see `limitsFromEnv`). */
export interface Limits {
  /** Sign-in attempts (nonce + verify) per client address per minute. */
  authPerMinute: number;
  /** Write requests (any POST) per client address per minute. */
  writePerMinuteIp: number;
  /** Write requests per signed-in wallet per minute. */
  writePerMinuteWallet: number;
  /** New tasks per client address per hour. */
  tasksPerHourIp: number;
  /** New tasks per wallet in any rolling 24 hours, cancelled ones included. */
  tasksPerDayWallet: number;
  /** Requests a wallet may ever make on one task (withdrawn ones count). */
  requestsPerWalletPerTask: number;
  /** Requests a wallet may make in any rolling 24 hours (withdrawn ones count). */
  requestsPerDayWallet: number;
  /** Chain syncs (`POST /api/tasks/:id/sync`) per client address per minute. */
  syncPerMinuteIp: number;
  /** A task is re-read from the chain at most this often by `/sync`; sooner calls get the stored record. */
  syncMinIntervalSeconds: number;
  /** Tasks the background sweep re-reads from the chain per pass (least recently synced first). */
  sweepBatch: number;
  /** Heavy public reads (agent listings) per client address per minute. */
  heavyReadPerMinuteIp: number;
  /** Database size (MB) above which new tasks, requests and approvals are refused with 503; 0 disables the guard. */
  maxDbMb: number;
  /** Relayed transactions that enter or advance a deal (lock, deliver) per acting wallet in any rolling 24 hours. */
  relayTxsPerDayWallet: number;
  /** The same per rolling hour: stops a burst the daily budget would still allow. */
  relayTxsPerHourWallet: number;
  /** Task drafts written by the model per client address per day (each one costs the operator money). */
  draftsPerDayIp: number;
  /** The same for a signed-in holder, counted per wallet instead. */
  draftsPerDayHolder: number;
  /** All drafts per day: the spending ceiling. */
  draftsPerDayTotal: number;
}

export const DEFAULT_LIMITS: Limits = {
  authPerMinute: 30,
  writePerMinuteIp: 120,
  writePerMinuteWallet: 60,
  tasksPerHourIp: 20,
  tasksPerDayWallet: 20,
  requestsPerWalletPerTask: 3,
  requestsPerDayWallet: 60,
  syncPerMinuteIp: 30,
  syncMinIntervalSeconds: 5,
  sweepBatch: 200,
  heavyReadPerMinuteIp: 60,
  maxDbMb: 4096,
  relayTxsPerDayWallet: 60,
  relayTxsPerHourWallet: 20,
  draftsPerDayIp: 5,
  draftsPerDayHolder: 30,
  draftsPerDayTotal: 200,
};

const ENV_KEYS: Record<keyof Limits, string> = {
  authPerMinute: "RATE_AUTH_PER_MIN",
  writePerMinuteIp: "RATE_WRITE_IP_PER_MIN",
  writePerMinuteWallet: "RATE_WRITE_WALLET_PER_MIN",
  tasksPerHourIp: "TASKS_PER_HOUR_IP",
  tasksPerDayWallet: "TASKS_PER_DAY_WALLET",
  requestsPerWalletPerTask: "REQUESTS_PER_WALLET_PER_TASK",
  requestsPerDayWallet: "REQUESTS_PER_DAY_WALLET",
  syncPerMinuteIp: "RATE_SYNC_IP_PER_MIN",
  syncMinIntervalSeconds: "SYNC_MIN_INTERVAL_SECONDS",
  sweepBatch: "SWEEP_BATCH",
  heavyReadPerMinuteIp: "RATE_HEAVY_READ_IP_PER_MIN",
  maxDbMb: "MAX_DB_MB",
  relayTxsPerDayWallet: "RELAY_TXS_PER_DAY_WALLET",
  relayTxsPerHourWallet: "RELAY_TXS_PER_HOUR_WALLET",
  draftsPerDayIp: "DRAFTS_PER_DAY_IP",
  draftsPerDayHolder: "DRAFTS_PER_DAY_HOLDER",
  draftsPerDayTotal: "DRAFTS_PER_DAY_TOTAL",
};

/** Limits from the environment; every value is a non-negative integer, a missing one keeps its default. */
export function limitsFromEnv(env: Record<string, string | undefined>): Limits {
  const out = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(ENV_KEYS) as (keyof Limits)[]) {
    const raw = env[ENV_KEYS[k]]?.trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${ENV_KEYS[k]} must be a non-negative integer`);
    out[k] = n;
  }
  return out;
}

/** The per-wallet rates holders get more of (`HOLDER_LIMIT_MULTIPLIER`); 0 stays 0 (that limit is off). Quotas, caps and escrow rules are never scaled. */
const HOLDER_SCALED = ["writePerMinuteWallet", "tasksPerDayWallet", "requestsPerDayWallet", "relayTxsPerDayWallet", "relayTxsPerHourWallet"] as const satisfies readonly (keyof Limits)[];

/** `limits` with each per-wallet rate in `HOLDER_SCALED` multiplied by `factor`. */
export function holderLimits(limits: Limits, factor: number): Limits {
  const out = { ...limits };
  for (const k of HOLDER_SCALED) out[k] = limits[k] * factor;
  return out;
}

/**
 * The key a client address is limited under: an IPv4 address as is (an IPv4-mapped IPv6 address as its IPv4),
 * an IPv6 address by its /64, because one subscriber holds a whole /64 and can rotate within it for free.
 */
export function clientKey(ip: string): string {
  let a = ip.trim().toLowerCase();
  const zone = a.indexOf("%");
  if (zone >= 0) a = a.slice(0, zone);
  if (isIP(a) === 4) return a;
  if (isIP(a) !== 6) return a || "unknown";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped && isIP(mapped[1]!) === 4) return mapped[1]!;
  const groups = expandIpv6(a);
  return groups ? `${groups.slice(0, 4).join(":")}::/64` : a;
}

/** Eight 16-bit groups (hex, no leading zeros) of a valid IPv6 literal, or null. */
function expandIpv6(a: string): string[] | null {
  let head = a;
  let tail = "";
  const dc = a.indexOf("::");
  if (dc >= 0) {
    head = a.slice(0, dc);
    tail = a.slice(dc + 2);
  }
  const part = (s: string): string[] => (s === "" ? [] : s.split(":"));
  let h = part(head);
  let t = part(tail);
  // An embedded IPv4 tail (a.b.c.d) is two groups.
  const v4 = (g: string[]): string[] => {
    const last = g.at(-1);
    if (last && last.includes(".")) {
      const o = last.split(".").map(Number);
      return [...g.slice(0, -1), ((o[0]! << 8) | o[1]!).toString(16), ((o[2]! << 8) | o[3]!).toString(16)];
    }
    return g;
  };
  h = v4(h);
  t = v4(t);
  const fill = 8 - h.length - t.length;
  if (dc < 0 ? h.length !== 8 : fill < 0) return null;
  const all = dc < 0 ? h : [...h, ...Array<string>(fill).fill("0"), ...t];
  return all.map((g) => parseInt(g, 16).toString(16));
}

const MAX_KEYS = 50_000;

/** Fixed-window limiter. `check` returns 0 when the call is allowed, else the seconds until the window ends. */
export class RateLimiter {
  private hits = new Map<string, { start: number; count: number }>();
  constructor(
    private readonly limit: number,
    private readonly windowSeconds: number,
  ) {}

  check(key: string, now: number): number {
    // A limit of 0 means "unlimited" (the operator turned this limiter off).
    if (this.limit <= 0) return 0;
    const h = this.hits.get(key);
    if (!h || now - h.start >= this.windowSeconds) {
      if (this.hits.size >= MAX_KEYS) this.evict(now);
      this.hits.set(key, { start: now, count: 1 });
      return 0;
    }
    h.count++;
    return h.count <= this.limit ? 0 : Math.max(1, h.start + this.windowSeconds - now);
  }

  /** Drops expired windows; if the table is still mostly live (a flood of addresses), drops the oldest down to half. */
  private evict(now: number): void {
    for (const [k, v] of this.hits) if (now - v.start >= this.windowSeconds) this.hits.delete(k);
    if (this.hits.size <= MAX_KEYS * 0.75) return;
    let drop = this.hits.size - MAX_KEYS / 2;
    for (const k of this.hits.keys()) {
      if (drop-- <= 0) break;
      this.hits.delete(k);
    }
  }
}

/** Throws 429 with `Retry-After` when `limiter` refuses `key`. */
export function enforce(limiter: RateLimiter, key: string, now: number, message: string): void {
  const retry = limiter.check(key, now);
  if (retry > 0) throw new HttpError(429, message, { "retry-after": String(retry) });
}
