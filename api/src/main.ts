import { isIP } from "node:net";
import { createApp } from "./app.ts";
import { createViemChain, waitForEscrow } from "./chain.ts";
import { settingsFromEnv } from "./config.ts";
import { openDb } from "./db.ts";
import { createEscrowWatcher } from "./watch-escrow.ts";
import { loadWebhookKey } from "./secretbox.ts";
import { MAX_REQUEST_BYTES } from "./http.ts";

export { createApp } from "./app.ts";

/** In-flight requests (a lock or release waits for a mined receipt) get this long to finish at shutdown. */
const DRAIN_MS = 10_000;
/** How often finished vote weeks are looked for: the longest the balance snapshot trails Monday 00:00 UTC. */
const VOTE_CLOSE_INTERVAL_MS = 10_000;

if (import.meta.main) {
  const s = settingsFromEnv();
  const db = openDb(s.dbPath);
  const chain = createViemChain({
    rpcUrl: s.config.rpcUrl,
    rpcFallbackUrls: s.rpcFallbackUrls,
    chainId: s.config.chainId,
    escrow: s.config.escrow,
    usdg: s.config.usdg.address,
    relayerPrivateKey: s.relayerPrivateKey,
    verifierPrivateKey: s.verifierPrivateKey,
    identityRegistry: s.config.reputation.identityRegistry,
    reputationRegistry: s.config.reputation.reputationRegistry,
    fromBlock: s.fromBlock,
  });
  // The API answers 503 until the escrow has been read once; the site itself is served from the first second.
  let ready = false;
  const app = createApp({ db, chain, config: s.config, webhookKey: loadWebhookKey(process.env, s.dbPath), sweepIntervalSeconds: s.syncIntervalSeconds, isReady: () => ready });
  const isLoopback = (ip: string | undefined) => ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  const server = Bun.serve({
    port: s.port,
    // Behind a Cloudflare tunnel the server is only reachable on loopback; set HOST=0.0.0.0 to expose it directly.
    hostname: process.env.HOST ?? "127.0.0.1",
    // Lock/release wait for a mined receipt; keep the connection open long enough.
    idleTimeout: 120,
    // The largest body any route accepts (dispute evidence); each route enforces its own, smaller cap.
    maxRequestBodySize: MAX_REQUEST_BYTES,
    fetch: (req, srv) => {
      const peer = srv.requestIP(req)?.address;
      // cloudflared connects from loopback and forwards the visitor's address; never trust the header from anyone else,
      // and never a value that is not an IP address (it becomes a rate-limit key).
      const forwarded = req.headers.get("cf-connecting-ip")?.trim();
      const ip = isLoopback(peer) && forwarded && isIP(forwarded) ? forwarded : peer;
      return app.fetch(req, ip);
    },
  });
  console.log(
    `SeaLCove API on ${server.url} · chain ${s.config.chainId} · escrow ${s.config.escrow} · relayer ${chain.relayer} · ` +
      `arbiter ${s.config.arbiter} · verifier ${s.config.verifier ?? "none (auto-release off)"} · ` +
      `reputation ${s.config.reputation.enabled ? "on" : "off"} · token ${s.config.token ? `${s.config.token.symbol} ${s.config.token.address}` : "none (holder utility off)"} · ` +
      `telegram alerts ${s.config.telegramBotToken ? "on" : "off"} · public url ${s.config.publicUrl} · db ${s.dbPath}`,
  );

  let timer: ReturnType<typeof setInterval> | undefined;
  let notifyTimer: ReturnType<typeof setInterval> | undefined;
  let watchTimer: ReturnType<typeof setInterval> | undefined;
  let voteTimer: ReturnType<typeof setInterval> | undefined;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    clearInterval(notifyTimer);
    clearInterval(watchTimer);
    clearInterval(voteTimer);
    // Stop accepting, then let relays in flight finish before the database goes away.
    void server.stop();
    const clean = await app.drain(DRAIN_MS);
    if (!clean) console.error(`[api] shutdown: work still in flight after ${DRAIN_MS / 1000}s; closing anyway`);
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  // Every lock names the arbiter (and verifier) this server was configured with; the escrow refuses any other.
  // An RPC that is down at boot is waited for (backoff); a configuration that disagrees with the escrow is fatal.
  try {
    await waitForEscrow(chain, s.config, { log: (m) => console.error(m) });
  } catch (err) {
    console.error(`[api] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  ready = true;
  console.log("[api] escrow settings match; API ready");
  app.startTelegram();
  // A TOKEN_ADDRESS that is not an ERC-20 would silently make everyone a non-holder: say so at boot (not fatal: the RPC may be flapping).
  if (s.config.token) {
    chain.tokenDecimals(s.config.token.address).catch((err) => console.error(`[api] TOKEN_ADDRESS ${s.config.token!.address} is not readable as an ERC-20: ${err instanceof Error ? err.message : String(err)}`));
  }

  if (s.config.token) {
    voteTimer = setInterval(() => {
      if (!stopping) app.closeVotes().catch((err) => console.error("[api] closing the weekly vote failed", err));
    }, VOTE_CLOSE_INTERVAL_MS);
  }

  // Webhooks do not wait for the chain sweep: events the API itself wrote go out within a few seconds.
  if (s.notifyIntervalSeconds > 0) {
    notifyTimer = setInterval(() => {
      if (!stopping) app.notify().catch((err) => console.error("[api] webhook pass failed", err));
    }, s.notifyIntervalSeconds * 1000);
  }

  // On-chain changes that bypass the API (a claim or a ruling sent straight to the escrow) are noticed from the escrow's logs within seconds.
  if (s.escrowWatchIntervalSeconds > 0) {
    const watcher = createEscrowWatcher({ db, chain, syncTask: (id) => app.syncTask(id) });
    console.log(`[api] escrow watcher: reading the escrow's logs every ${s.escrowWatchIntervalSeconds} s`);
    watchTimer = setInterval(() => {
      if (!stopping) void watcher.pass();
    }, s.escrowWatchIntervalSeconds * 1000);
  }

  // The chain is the source of truth: re-read open agreements (direct calls, missed events) and retry reputation feedback.
  let sweeping = false;
  if (s.syncIntervalSeconds > 0) {
    timer = setInterval(() => {
      if (sweeping || stopping) return;
      sweeping = true;
      app
        .sweep()
        .catch((err) => console.error("[api] sweep failed", err))
        .finally(() => {
          sweeping = false;
        });
    }, s.syncIntervalSeconds * 1000);
  }
}
