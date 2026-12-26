import type { Database } from "bun:sqlite";
import type { Address } from "viem";
import { issueNonce, logout, sessionAddress, sessionCookie, signIn, type AuthDeps } from "./auth.ts";
import { ChainCheckError, ChainError, type EscrowChain } from "./chain.ts";
import { isLoopbackHost, siweHosts, type ServerConfig } from "./config.ts";
import {
  arbiterCases,
  attestMilestone,
  claimMilestone,
  disputeMilestone,
  expireDispute,
  registerArbiterKey,
  resolveMilestone,
  respondMilestone,
} from "./disputes.ts";
import { HttpError, MAX_BODY_BYTES, MAX_EVIDENCE_BODY_BYTES, MAX_SMALL_BODY_BYTES, address, json, readJson } from "./http.ts";
import { RateLimiter, clientKey, enforce, holderLimits } from "./limits.ts";
import { badgeSvg } from "./badge.ts";
import { createPaidScan } from "./paid-scan.ts";
import { createChecker } from "./checker.ts";
import { chatModel, createDrafter, type ChatModel } from "./drafter.ts";
import { chainOwner, createScanner, socketAnalyzer, sourcifyLookup, type ScanParts } from "./scanner.ts";
import { createFeed } from "./feed.ts";
import { createFinished } from "./finished.ts";
import { teamParam } from "./team.ts";
import { createMetrics, prometheus } from "./metrics.ts";
import type { Deps } from "./model.ts";
import { deleteWebhook, getWebhook, listDeliveries, makeSender, notifySweep, pullEvents, redeliver, sealLegacySecrets, setWebhook, testWebhook, type Resolver, type Sender } from "./notify.ts";
import { createTelegram, type TelegramFetch } from "./telegram.ts";
import { createProof } from "./proof.ts";
import { appConfig, createAgentReads, createStats, registrationFile } from "./public.ts";
import { createReputationReads } from "./reputation-read.ts";
import { createHolders } from "./token.ts";
import { createVoting } from "./vote.ts";
import { notFoundPage, securityHeaders, serveStatic } from "./static.ts";
import { sweep, syncTask, syncTaskRoute } from "./sync.ts";
import {
  approveWorker,
  cancelTask,
  declineRequest,
  deliverMilestone,
  requestRevision,
  listTasks,
  lockMilestone,
  postTask,
  refundMilestone,
  releaseMilestone,
  requestTask,
  taskDetail,
  unassignWorker,
  withdrawRequest,
} from "./tasks.ts";

export interface AppOptions {
  db: Database;
  chain: EscrowChain;
  config: ServerConfig;
  /** Unix seconds; injectable for tests. */
  now?: () => number;
  /** Seconds between `sweep()` calls (0 = no sweeper): `/healthz` reports unhealthy when sweeps stop coming. Default 60. */
  sweepIntervalSeconds?: number;
  /** False while the server still waits for the chain RPC at boot: API routes answer 503, static files are served. */
  isReady?: () => boolean;
  /** Seals the webhook signing secrets at rest (32 bytes; see secretbox.ts). */
  webhookKey: Uint8Array;
  /** Delivers webhook events (tests inject a fake); the default POSTs over HTTPS to public hosts only. */
  webhookSender?: Sender;
  /** Resolves a webhook host when it is registered (tests inject a fake). */
  webhookResolver?: Resolver;
  /** Replaces the model behind the Task Drafter and the delivery check (tests). */
  chatModel?: ChatModel;
  /** Replaces the scanner's Sourcify, chain and analyzer calls (tests). */
  scanParts?: ScanParts;
  /** Replaces the `fetch` the Telegram Bot API is called with (tests). */
  telegramFetch?: TelegramFetch;
}

export interface App {
  /** `ip` is the client address (from `server.requestIP`), used for rate limiting. */
  fetch(req: Request, ip?: string): Promise<Response>;
  /** One background pass: sync tasks with money in escrow, then retry reputation feedback that failed earlier, then `notify()`. */
  sweep(): Promise<void>;
  /**
   * One webhook pass: queue events from the rows and deliver what is due. Cheap enough to run every few seconds, so
   * webhooks do not wait for the chain sweep; a pass already running is joined, never doubled.
   */
  notify(): Promise<void>;
  /** Starts the Telegram bot's long polling, which `drain` stops. Does nothing without a bot token. */
  startTelegram(): void;
  /** One round of the bot's polling (tests); false without a bot or when Telegram did not answer. */
  pollTelegram(): Promise<boolean>;
  /**
   * Freezes the weekly vote of every finished week. Cheap enough to run every few seconds, so balances are read right
   * after Monday 00:00 UTC, not when somebody next opens the page. Does nothing without a configured token.
   */
  closeVotes(): Promise<void>;
  /**
   * Syncs one task with the chain exactly like a sweeper visit (no minimum interval, a milestone another action is
   * working on is left to that action); rejects when the chain cannot be read. The escrow log watcher calls it for
   * the tasks whose agreements just emitted an event; shutdown waits for it like for a request.
   */
  syncTask(id: string): Promise<void>;
  /** Resolves once all best-effort background work (reputation feedback) started so far has finished. */
  idle(): Promise<void>;
  /**
   * Shutdown: refuses new requests (503) and waits until every request in flight and all background work (relays,
   * reputation feedback) has finished, or `timeoutMs` has passed. True when everything finished in time.
   */
  drain(timeoutMs: number): Promise<boolean>;
}

/** How a route's body is capped. Anything bigger is refused with 413 before it is read. */
type BodyKind = "small" | "box" | "evidence";
const BODY_BYTES: Record<BodyKind, number> = { small: MAX_SMALL_BODY_BYTES, box: MAX_BODY_BYTES, evidence: MAX_EVIDENCE_BODY_BYTES };

interface RouteOptions {
  /** Refuse with 401 before reading the body when there is no session. */
  auth?: boolean;
  body?: BodyKind;
}

interface Ctx {
  req: Request;
  url: URL;
  host: string;
  secure: boolean;
  me: Address | null;
  ip: string;
  params: string[];
  maxBytes: number;
}

type Handler = (c: Ctx) => Promise<Response> | Response;

export function createApp(o: AppOptions): App {
  const pending = new Set<Promise<void>>();
  const spawn: Deps["spawn"] = (work) => {
    const p: Promise<void> = Promise.resolve()
      .then(work)
      .catch((err) => console.error("[api] background task failed", err))
      .finally(() => pending.delete(p));
    pending.add(p);
  };
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const limits = o.config.limits;
  const d: Deps = { db: o.db, chain: o.chain, config: o.config, now, limits, holders: createHolders(o.chain, o.config, now), assertRoom: () => assertRoom(), spawn, webhookKey: o.webhookKey };
  const sealed = sealLegacySecrets(d.db, d.webhookKey); // a database from before secrets were sealed
  if (sealed > 0) console.log(`[api] sealed the signing secret of ${sealed} webhook(s)`);
  const auth: AuthDeps = { db: d.db, chain: d.chain, chainId: d.config.chainId, hosts: siweHosts(d.config), now: d.now };
  const stats = createStats(d);
  const metrics = createMetrics(d);
  const proof = createProof(d);
  const agents = createAgentReads(d);
  const finished = createFinished(d);
  const reputation = createReputationReads(d);
  const feed = createFeed(d, stats);
  const model = o.chatModel ?? (d.config.drafter ? chatModel(d.config.drafter) : null);
  // Drafts and delivery checks spend the same operator credit, so they share one daily total.
  const modelTotal = new RateLimiter(d.limits.draftsPerDayTotal, 86_400);
  const drafter = model && createDrafter(d, model, modelTotal);
  const checker = model && createChecker(d, model, modelTotal);
  const scanParts =
    o.scanParts ??
    (d.config.scannerSocket
      ? { lookup: sourcifyLookup(d.config.chainId), analyze: socketAnalyzer(d.config.scannerSocket), owner: chainOwner(d.config.rpcUrl) }
      : null);
  const scanner = scanParts && createScanner(d, scanParts);
  const paidScan = scanner && d.config.x402 ? createPaidScan(d, scanner, d.config.x402) : null;
  const https = d.config.publicUrl.startsWith("https://");
  const headers = securityHeaders(d.config.rpcUrl, https);
  const isReady = o.isReady ?? (() => true);
  const sweepEvery = o.sweepIntervalSeconds ?? 60;
  const startedAt = d.now();
  let sweeperLastRun = 0;
  let draining = false;
  const shutdown = new AbortController(); // ends the feed's long polls so a drain does not wait for them
  let inflight = 0;

  const authLimiter = new RateLimiter(limits.authPerMinute, 60);
  const attestLimiter = new RateLimiter(30, 60);
  const proofLimiter = new RateLimiter(120, 60);
  const writeIpLimiter = new RateLimiter(limits.writePerMinuteIp, 60);
  const writeWalletLimiter = new RateLimiter(limits.writePerMinuteWallet, 60);
  // Holders get their own, proportionally higher window (HOLDER_LIMIT_MULTIPLIER); the counters of the two never mix.
  const writeHolderLimiter = d.config.token ? new RateLimiter(holderLimits(limits, d.config.token.limitMultiplier).writePerMinuteWallet, 60) : writeWalletLimiter;
  const taskIpLimiter = new RateLimiter(limits.tasksPerHourIp, 3600);
  const syncLimiter = new RateLimiter(limits.syncPerMinuteIp, 60);
  const heavyLimiter = new RateLimiter(limits.heavyReadPerMinuteIp, 60);
  const eventsLimiter = new RateLimiter(120, 60);
  const MAX_WAITS_PER_WALLET = 2;
  const waiting = new Map<string, number>(); // long polls on GET /api/events in flight, per wallet

  // Database size guard: refuses routes that add data without moving money once the file passes MAX_DB_MB.
  let roomCheckedAt = -Infinity;
  let roomFull = false;
  function assertRoom(): void {
    if (limits.maxDbMb <= 0) return;
    if (d.now() - roomCheckedAt >= 5) {
      roomCheckedAt = d.now();
      const pages = d.db.query<{ page_count: number }, []>("PRAGMA page_count").get()!.page_count;
      const size = d.db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
      roomFull = pages * size >= limits.maxDbMb * 1024 * 1024;
    }
    if (roomFull) throw new HttpError(503, "this server's storage is full: new tasks and requests are paused; settlement still works", { "retry-after": "3600" });
  }

  const webhookSend: Sender = o.webhookSender ?? makeSender(o.webhookResolver);
  const telegram = d.config.telegramBotToken ? createTelegram(d, d.config.telegramBotToken, o.telegramFetch) : null;
  // In the background: a slow or unreachable Telegram never holds up webhooks or the chain sweep.
  const flushTelegram = telegram ? () => d.spawn(() => telegram.flush(shutdown.signal)) : undefined;
  let notifying: Promise<void> | null = null;
  const notify = (): Promise<void> => (notifying ??= notifySweep(d, webhookSend, flushTelegram).finally(() => (notifying = null)));
  const routes: { method: string; re: RegExp; h: Handler; opts: RouteOptions }[] = [];
  const on = (method: string, pattern: string, h: Handler, opts: RouteOptions = {}) => {
    const re = new RegExp(`^${pattern.replace(/:[a-z]+/g, "([^/]+)")}$`);
    routes.push({ method, re, h, opts });
  };
  const body = (c: Ctx) => readJson(c.req, c.maxBytes);
  const limited = (c: Ctx) => enforce(authLimiter, c.ip, d.now(), "too many sign-in attempts; wait a minute");
  const heavy = (c: Ctx) => enforce(heavyLimiter, c.ip, d.now(), "too many requests for agent data; wait a minute");
  const signedIn: RouteOptions = { auth: true };
  const withBox: RouteOptions = { auth: true, body: "box" };
  const withEvidence: RouteOptions = { auth: true, body: "evidence" };

  on("GET", "/api/auth/nonce", (c) => {
    limited(c);
    return json({ nonce: issueNonce(auth) });
  });
  on("POST", "/api/auth/verify", async (c) => {
    limited(c);
    const { address: addr, token } = await signIn(auth, await body(c), c.host);
    // Browsers keep the session in the HttpOnly cookie only, out of reach of page scripts. SDK and MCP clients, which
    // have no cookie jar, ask for the token explicitly with `?token=1` and send it back as a Bearer token.
    const wantsToken = c.url.searchParams.get("token") === "1";
    return json(wantsToken ? { address: addr, token } : { address: addr }, 200, { "set-cookie": sessionCookie(token, c.secure) });
  });
  on("GET", "/api/auth/session", (c) => json({ address: c.me }));
  on("POST", "/api/auth/logout", (c) => {
    logout(auth, c.req);
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", c.secure, 0) });
  });

  on("GET", "/api/config", () => json(appConfig(d)));
  on("POST", "/api/draft", async (c) => {
    if (!drafter) throw new HttpError(404, "drafting is not enabled on this server");
    return json(await drafter(c.me, c.ip, await body(c)));
  });
  on(
    "POST",
    "/api/tasks/:id/check",
    async (c) => {
      if (!checker) throw new HttpError(404, "delivery checks are not enabled on this server");
      return json(await checker(c.me!, c.params[0]!, await body(c)), 200, { "cache-control": "no-store" });
    },
    { auth: true, body: "box" },
  );
  const scanning = () => {
    if (!scanner) throw new HttpError(404, "the contract scanner is not enabled on this server");
    return scanner;
  };
  on("POST", "/api/scan", async (c) => json(scanning().start(c.ip, await body(c)), 200, { "cache-control": "no-store" }));
  on("GET", "/api/scan/:address", (c) => json(scanning().get(c.params[0]!), 200, { "cache-control": "no-store" }));
  on("GET", "/api/x402/scan/:address", (c) => {
    if (!paidScan) throw new HttpError(404, "paid scans are not enabled on this server");
    heavy(c);
    return paidScan(c.req, c.params[0]!);
  });
  on("GET", "/api/stats", (c) => json(stats(teamParam(c.url))));
  on("GET", "/api/metrics", () => json(metrics()));
  on("GET", "/api/proof/:id", async (c) => {
    enforce(proofLimiter, c.ip, d.now(), "too many proof requests; wait a minute");
    return json(await proof(c.params[0]!), 200, { "cache-control": "no-store", "access-control-allow-origin": "*" });
  });
  on("GET", "/api/agents", (c) => {
    heavy(c);
    return json(agents.list());
  });
  on("GET", "/api/finished", (c) => {
    heavy(c);
    return json(finished(c.url));
  });
  on("GET", "/api/reputation", async (c) => {
    heavy(c);
    return json(await reputation.index());
  });
  on("GET", "/api/reputation/:id", async (c) => {
    heavy(c);
    return json(await reputation.detail(c.params[0]!));
  });
  on("GET", "/api/agents/:address", (c) => {
    heavy(c);
    return json(agents.detail(address(c.params[0], "address")));
  });
  on("GET", "/api/agents/:address/badge.svg", (c) => {
    heavy(c);
    const svg = badgeSvg(agents.detail(address(c.params[0], "address")));
    return new Response(svg, { headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=300" } });
  });

  on("GET", "/api/tasks", async (c) => json(await listTasks(d, c.me, c.url)));
  on(
    "POST",
    "/api/tasks",
    async (c) => {
      enforce(taskIpLimiter, c.ip, d.now(), "too many tasks posted from this address; wait before posting more");
      return json(await postTask(d, c.me, await body(c)));
    },
    withBox,
  );
  on("GET", "/api/tasks/:id", async (c) => json(await taskDetail(d, c.me, c.params[0]!)));
  on("POST", "/api/tasks/:id/request", async (c) => json(await requestTask(d, c.me, c.params[0]!, await body(c))), signedIn);
  on("POST", "/api/tasks/:id/withdraw", (c) => json(withdrawRequest(d, c.me, c.params[0]!)), signedIn);
  on("POST", "/api/tasks/:id/decline", async (c) => json(declineRequest(d, c.me, c.params[0]!, await body(c))), signedIn);
  on("POST", "/api/tasks/:id/approve", async (c) => json(await approveWorker(d, c.me, c.params[0]!, await body(c))), withBox);
  on("POST", "/api/tasks/:id/unassign", async (c) => json(await unassignWorker(d, c.me, c.params[0]!)), signedIn);
  on("POST", "/api/tasks/:id/cancel", async (c) => json(await cancelTask(d, c.me, c.params[0]!)), signedIn);
  on("POST", "/api/tasks/:id/sync", async (c) => {
    enforce(syncLimiter, c.ip, d.now(), "too many sync requests; wait a minute");
    return json(await syncTaskRoute(d, c.params[0]!));
  });
  on("POST", "/api/tasks/:id/milestones/:i/lock", (c) => lockMilestone(d, c.me, c.req, c.params[0]!, c.params[1]!), signedIn);
  on(
    "POST",
    "/api/tasks/:id/milestones/:i/deliver",
    async (c) => json(await deliverMilestone(d, c.me, c.params[0]!, c.params[1]!, await body(c))),
    withBox,
  );
  on(
    "POST",
    "/api/tasks/:id/milestones/:i/revision",
    async (c) => json(await requestRevision(d, c.me, c.params[0]!, c.params[1]!, await body(c))),
    withBox,
  );
  on(
    "POST",
    "/api/tasks/:id/milestones/:i/release",
    async (c) => json(await releaseMilestone(d, c.me, c.params[0]!, c.params[1]!, await body(c))),
    signedIn,
  );
  on("POST", "/api/tasks/:id/milestones/:i/refund", async (c) => json(await refundMilestone(d, c.me, c.params[0]!, c.params[1]!)), signedIn);
  on(
    "POST",
    "/api/tasks/:id/milestones/:i/dispute",
    async (c) => json(await disputeMilestone(d, c.me, c.params[0]!, c.params[1]!, await body(c))),
    withEvidence,
  );
  on(
    "POST",
    "/api/tasks/:id/milestones/:i/respond",
    async (c) => json(await respondMilestone(d, c.me, c.params[0]!, c.params[1]!, await body(c))),
    withEvidence,
  );
  on("POST", "/api/tasks/:id/milestones/:i/claim", async (c) => json(await claimMilestone(d, c.me, c.params[0]!, c.params[1]!)), signedIn);
  on("POST", "/api/tasks/:id/milestones/:i/expire-dispute", async (c) => json(await expireDispute(d, c.me, c.params[0]!, c.params[1]!)), signedIn);
  on("POST", "/api/tasks/:id/milestones/:i/attest", async (c) => {
    enforce(attestLimiter, c.ip, d.now(), "too many attestation attempts; wait a minute");
    return json(await attestMilestone(d, c.req, c.params[0]!, c.params[1]!, await body(c)));
  });
  on(
    "POST",
    "/api/tasks/:id/milestones/:i/resolve",
    async (c) => json(await resolveMilestone(d, c.me, c.params[0]!, c.params[1]!, await body(c))),
    signedIn,
  );
  // The weekly vote exists only while a token is configured; without one these paths are as unknown as any other.
  const voting = d.config.token ? createVoting(d) : null;
  if (voting) {
    on("GET", "/api/vote", async (c) => json(await voting.status(c.me)));
    on("POST", "/api/vote", async (c) => json(await voting.cast(c.me, await body(c))), signedIn);
  }
  // Webhook notifications: one signed HTTPS endpoint per wallet (see notify.ts).
  on("GET", "/api/webhook", (c) => json(getWebhook(d, c.me!)), signedIn);
  on("POST", "/api/webhook", async (c) => json(await setWebhook(d, c.me!, await body(c), o.webhookResolver)), signedIn);
  on("POST", "/api/webhook/test", async (c) => json(await testWebhook(d, c.me!, webhookSend)), signedIn);
  on("GET", "/api/webhook/deliveries", (c) => json(listDeliveries(d, c.me!, c.url)), signedIn);
  on("POST", "/api/webhook/redeliver", async (c) => json(redeliver(d, c.me!, await body(c))), signedIn);
  on("POST", "/api/webhook/delete", (c) => json(deleteWebhook(d, c.me!)), signedIn);
  // Telegram alerts: the same events, sent to a chat the wallet linked (see telegram.ts).
  const alerts = () => {
    if (!telegram) throw new HttpError(404, "Telegram alerts are not enabled on this server");
    return telegram;
  };
  on("GET", "/api/telegram", (c) => json(alerts().status(c.me!), 200, { "cache-control": "no-store" }), signedIn);
  on("POST", "/api/telegram/link", async (c) => json(await alerts().link(c.me!), 200, { "cache-control": "no-store" }), signedIn);
  on("POST", "/api/telegram/unlink", (c) => json({ ok: true, removed: alerts().unlink(c.me!) }), signedIn);
  // A plain link for pages: it does not have to know the bot's name.
  on("GET", "/api/telegram/newtasks", async (c) => {
    heavy(c);
    return new Response(null, { status: 302, headers: { location: await alerts().botUrl("newtasks") } });
  });
  // The same events as a pull feed, for agents that cannot receive a webhook (see notify.ts `pullEvents`).
  on(
    "GET",
    "/api/events",
    async (c) => {
      const me = c.me!;
      enforce(eventsLimiter, me, d.now(), "too many event requests from this wallet; wait a minute");
      const holds = Number(c.url.searchParams.get("wait") ?? "0") > 0;
      if (holds) {
        if ((waiting.get(me) ?? 0) >= MAX_WAITS_PER_WALLET) throw new HttpError(429, `at most ${MAX_WAITS_PER_WALLET} waiting event requests per wallet`, { "retry-after": "5" });
        waiting.set(me, (waiting.get(me) ?? 0) + 1);
      }
      try {
        return json(await pullEvents(d, me, c.url, AbortSignal.any([c.req.signal, shutdown.signal])), 200, { "cache-control": "no-store" });
      } finally {
        if (holds) {
          const left = waiting.get(me)! - 1;
          if (left > 0) waiting.set(me, left);
          else waiting.delete(me);
        }
      }
    },
    signedIn,
  );
  on("POST", "/api/arbiter/key", async (c) => json(await registerArbiterKey(d, c.me, await body(c))), signedIn);
  on("GET", "/api/arbiter/cases", (c) => json(arbiterCases(d, c.me)), signedIn);

  function healthz(): Response {
    let db = true;
    try {
      d.db.query("SELECT 1").get();
    } catch {
      db = false;
    }
    const last = sweeperLastRun || startedAt;
    const sweeper = sweepEvery <= 0 || d.now() - last <= Math.max(5 * sweepEvery, 300);
    const ok = db && sweeper && isReady() && !draining;
    return json({ ok, db, sweeper, ready: isReady(), draining }, ok ? 200 : 503);
  }

  /** Redirects the other host (www, the origin's own name) and plain http to https on `CANONICAL_HOST`; loopback is never redirected. */
  function canonicalRedirect(req: Request, url: URL, host: string): Response | null {
    const canonical = d.config.canonicalHost;
    if (!canonical || isLoopbackHost(host)) return null;
    const plain = req.headers.get("x-forwarded-proto") === "http";
    if (host.toLowerCase() === canonical && !plain) return null;
    // 301 turns a POST into a GET; 308 keeps the method for the rare write that arrives on the wrong host.
    const status = req.method === "GET" || req.method === "HEAD" ? 301 : 308;
    return new Response(null, { status, headers: { location: `https://${canonical}${url.pathname}${url.search}` } });
  }

  async function handle(req: Request, ip: string): Promise<Response> {
    const url = new URL(req.url);
    const host = req.headers.get("host") ?? url.host;
    const forwardedProto = req.headers.get("x-forwarded-proto");
    const secure = url.protocol === "https:" || forwardedProto === "https" || https;
    const origin = `${secure ? "https" : "http"}://${host}`;

    if (draining) return json({ error: "the server is restarting; retry in a few seconds" }, 503, { "retry-after": "5" });
    const redirect = canonicalRedirect(req, url, host);
    if (redirect) return redirect;
    if (url.pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) return healthz();

    if (url.pathname === "/.well-known/agent-registration.json" && (req.method === "GET" || req.method === "HEAD")) {
      return json(registrationFile(origin, d), 200, { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
    }
    if (url.pathname === "/metrics" && (req.method === "GET" || req.method === "HEAD")) {
      return new Response(req.method === "HEAD" ? null : prometheus(metrics(), { sweeperLastRun }), {
        headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/feed.xml" && (req.method === "GET" || req.method === "HEAD")) {
      const xml = await feed();
      return new Response(req.method === "HEAD" ? null : xml, {
        headers: { "content-type": "application/atom+xml; charset=utf-8", "cache-control": "public, max-age=60", "access-control-allow-origin": "*" },
      });
    }
    if (!url.pathname.startsWith("/api/")) {
      return (await serveStatic(req, url, d.config)) ?? (await notFoundPage(req, d.config));
    }

    try {
      if (!isReady()) throw new HttpError(503, "the server is starting: waiting for the chain RPC", { "retry-after": "5" });
      const write = req.method !== "GET" && req.method !== "HEAD";
      // Cookie sessions + cross-site POST: refuse writes whose Origin is another site (SameSite=Lax is the first line).
      if (write) {
        const reqOrigin = req.headers.get("origin");
        if (reqOrigin) {
          let originHost = "";
          try {
            originHost = new URL(reqOrigin).host;
          } catch {
            originHost = "";
          }
          if (originHost !== host) throw new HttpError(403, "cross-origin request refused");
        }
        enforce(writeIpLimiter, ip, d.now(), "too many requests from this address; slow down");
      }
      let pathMatched = false;
      for (const { method, re, h, opts } of routes) {
        const m = re.exec(url.pathname);
        if (!m) continue;
        pathMatched = true;
        if (method !== req.method) continue;
        let params: string[];
        try {
          params = m.slice(1).map((p) => decodeURIComponent(p));
        } catch {
          throw new HttpError(400, "malformed percent-encoding in the path");
        }
        const me = sessionAddress(auth, req);
        // Cheapest refusals first, all before the body is read: no session, a wallet over its rate, a body over its cap.
        if (opts.auth && !me) throw new HttpError(401, "sign in first");
        if (write && me) {
          const limiter = (await d.holders.isHolder(me)) ? writeHolderLimiter : writeWalletLimiter;
          enforce(limiter, me, d.now(), "too many requests from this wallet; slow down");
        }
        const maxBytes = BODY_BYTES[opts.body ?? "small"];
        if (write && Number(req.headers.get("content-length") ?? "0") > maxBytes) throw new HttpError(413, "request body too large");
        return await h({ req, url, host, secure, ip, params, me, maxBytes });
      }
      if (pathMatched) throw new HttpError(405, "method not allowed");
      throw new HttpError(404, "no such API route");
    } catch (e) {
      if (e instanceof HttpError) {
        return json(e.body ?? { error: e.message }, e.status, e.headers);
      }
      if (e instanceof ChainCheckError) return json({ error: e.message }, 422);
      if (e instanceof ChainError) return json({ error: e.message }, 502);
      if (e instanceof Error && /constraint|task is final|illegal|milestone is final|never deleted|a closed vote|reputation is recorded|a dispute needs/i.test(e.message) && "code" in e) {
        // A trigger or constraint caught a race the CAS checks did not: report it as a state conflict.
        return json({ error: `state conflict: ${e.message}` }, 409);
      }
      console.error(`[api] ${req.method} ${url.pathname}`, e);
      return json({ error: "internal error" }, 500);
    }
  }

  return {
    async fetch(req, ip = "local") {
      inflight++;
      try {
        const res = await handle(req, clientKey(ip));
        for (const [k, v] of Object.entries(headers)) if (!res.headers.has(k)) res.headers.set(k, v);
        return res;
      } finally {
        inflight--;
      }
    },
    async sweep() {
      await sweep(d);
      await notify();
      sweeperLastRun = d.now();
    },
    notify,
    startTelegram() {
      if (telegram) d.spawn(() => telegram.run(shutdown.signal));
    },
    pollTelegram: async () => (await telegram?.poll(shutdown.signal)) ?? false,
    async closeVotes() {
      inflight++;
      try {
        await voting?.closeDueWeeks();
      } finally {
        inflight--;
      }
    },
    async syncTask(id) {
      inflight++;
      try {
        await syncTask(d, id);
      } finally {
        inflight--;
      }
    },
    async idle() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
    async drain(timeoutMs) {
      draining = true;
      shutdown.abort();
      const deadline = Date.now() + timeoutMs;
      while (inflight > 0 || pending.size > 0) {
        if (Date.now() >= deadline) return false;
        await Bun.sleep(20);
      }
      return true;
    },
  };
}
