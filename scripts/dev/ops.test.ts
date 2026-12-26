// Alerting and off-box backup scripts, run against local mocks: a Telegram Bot API and an S3 server that verifies
// AWS Signature V4 and the payload hash exactly like S3/R2 do. Run with: bun test scripts/dev/ops.test.ts
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(90_000); // gpg key generation and process spawns are slow on small hosts
const OPS = resolve(import.meta.dir, "..", "ops");
const AK = "AKIATESTKEY";
const SK = "test/secret+key0123456789";
const sha = (d: string | Uint8Array) => createHash("sha256").update(d).digest("hex");
const hmac = (k: Buffer | string, d: string) => createHmac("sha256", k).update(d).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// ---- mock S3 -------------------------------------------------------------------------------------------------
const objects = new Map<string, Uint8Array>();
const s3log: string[] = [];
let s3Truncate = false; // simulate a store that keeps fewer bytes than were sent

/** The S3 server side of SigV4: rebuild the canonical request from the headers the client says it signed. */
function verify(req: Request, body: Uint8Array): string | null {
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(req.headers.get("authorization") ?? "");
  if (!m) return "bad Authorization header";
  const [, ak, date, region, signed, sig] = m as unknown as [string, string, string, string, string, string];
  if (ak !== AK) return "unknown access key";
  const payload = req.headers.get("x-amz-content-sha256");
  if (!payload) return "missing x-amz-content-sha256";
  if (req.method === "PUT" && payload !== sha(body)) return "payload hash does not match the body";
  const amzDate = req.headers.get("x-amz-date") ?? "";
  if (!amzDate.startsWith(date)) return "x-amz-date does not match the credential scope";
  const url = new URL(req.url);
  const query = [...url.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
  const headers = signed.split(";").map((h) => `${h}:${(req.headers.get(h) ?? "").trim()}\n`).join("");
  const canonical = [req.method, url.pathname, query, headers, signed, payload].join("\n");
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${SK}`, date), region), "s3"), "aws4_request");
  return createHmac("sha256", key).update(toSign).digest("hex") === sig ? null : "signature mismatch";
}

const s3 = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = new Uint8Array(await req.arrayBuffer());
    const url = new URL(req.url);
    const bad = verify(req, body);
    s3log.push(`${req.method} ${url.pathname}${url.search}${bad ? ` -> ${bad}` : ""}`);
    if (bad) return new Response(`<Error>${bad}</Error>`, { status: 403 });
    const m = /^\/bucket\/(.*)$/.exec(url.pathname);
    if (!m) return new Response("no such bucket", { status: 404 });
    const key = m[1]!;
    if (req.method === "PUT") { objects.set(key, s3Truncate ? body.slice(0, Math.max(1, body.length - 1)) : body); return new Response(null, { status: 200 }); }
    if (req.method === "DELETE") { objects.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === "GET" && key === "") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = Number(url.searchParams.get("continuation-token") ?? 0);
      const page = all.slice(start, start + 2); // tiny pages so listing must follow the continuation token
      const next = start + 2 < all.length ? `<IsTruncated>true</IsTruncated><NextContinuationToken>${start + 2}</NextContinuationToken>` : "";
      return new Response(`<ListBucketResult>${page.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}${next}</ListBucketResult>`);
    }
    const obj = objects.get(key);
    if (!obj) return new Response("<Error>NoSuchKey</Error>", { status: 404 });
    return new Response(obj as unknown as BodyInit); // GET and HEAD (Bun drops the body for HEAD and keeps the length)
  },
});

// ---- mock Telegram -------------------------------------------------------------------------------------------
const TOKEN = "123456:ABC-def_ghi";
const sent: URLSearchParams[] = [];
let updates: unknown[] = [];
let tgDown = false;
let tgFailures = 0; // number of sends to reject before accepting again
const tg = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith(`/bot${TOKEN}/`)) return new Response('{"ok":false}', { status: 401 });
    const method = url.pathname.slice(`/bot${TOKEN}/`.length);
    if (method === "getMe") return Response.json({ ok: true, result: { username: "sealcove_alert_bot" } });
    if (method === "getUpdates") return Response.json({ ok: true, result: updates });
    if (method === "sendMessage") {
      if (tgDown || tgFailures > 0) {
        tgFailures--;
        return new Response('{"ok":false}', { status: 502 });
      }
      sent.push(new URLSearchParams(await req.text()));
      return Response.json({ ok: true });
    }
    return new Response("{}", { status: 404 });
  },
});

afterAll(() => { s3.stop(true); tg.stop(true); });

const tmpRoots: string[] = [];
function home(): string {
  const h = mkdtempSync(join(tmpdir(), "ops-"));
  tmpRoots.push(h);
  mkdirSync(join(h, ".sealcove", "db-backups"), { recursive: true });
  return h;
}
afterAll(() => tmpRoots.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Async on purpose: the mock servers live in this process, so blocking it would deadlock the script under test. */
async function run(script: string, args: string[], env: Record<string, string>, h: string) {
  const p = Bun.spawn(["bash", join(OPS, script), ...args], {
    env: { PATH: process.env.PATH!, HOME: h, TMPDIR: h, ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

// ---- alerts --------------------------------------------------------------------------------------------------
describe("send_alert", () => {
  const call = async (env: Record<string, string>, text = "disk full") => {
    const p = Bun.spawn(["bash", "-c", `. ${OPS}/lib-alert.sh; send_alert "$1"; echo rc=$?`, "x", text], {
      env: { PATH: process.env.PATH!, HOME: home(), ...env }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { rc: /rc=(\d+)/.exec(out)?.[1], err };
  };
  const telegram = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "-100777", TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}` };

  test("delivers to Telegram with the exact text and chat", async () => {
    sent.length = 0;
    expect((await call(telegram, "relayer low: 0.0005 ETH & more <b>")).rc).toBe("0");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.get("chat_id")).toBe("-100777");
    expect(sent[0]!.get("text")).toBe("relayer low: 0.0005 ETH & more <b>");
  });
  test("a send that fails for a moment is tried again, not lost", async () => {
    sent.length = 0;
    tgFailures = 2;
    const r = await call(telegram, "backup failed");
    tgFailures = 0;
    expect(r.rc).toBe("0");
    expect(sent.map((s) => s.get("text"))).toEqual(["backup failed"]);
  });
  test("reports 2 when no channel is configured, 1 when delivery fails", async () => {
    expect((await call({})).rc).toBe("2");
    tgDown = true;
    const r = await call(telegram);
    tgDown = false;
    expect(r.rc).toBe("1");
    expect(r.err).toContain("telegram delivery failed");
    expect(r.err).not.toContain(TOKEN); // the token must not leak into logs
  });
  test("a half-configured Telegram is an error, not silence", async () => {
    const r = await call({ TELEGRAM_BOT_TOKEN: TOKEN });
    expect(r.rc).toBe("1");
    expect(r.err).toContain("half configured");
  });
});

describe("setup-alerts.sh", () => {
  const base = () => ({ TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}` });
  test("finds the chat, sends a test message and only then writes alert.env (mode 600), keeping other lines", async () => {
    const h = home();
    writeFileSync(join(h, ".sealcove", "alert.env"), "ALERT_WEBHOOK_URL=https://example.invalid/x\nTELEGRAM_CHAT_ID=old\n");
    updates = [{ message: { chat: { id: 5 } } }, { message: { chat: { id: 4242 } } }];
    sent.length = 0;
    const r = await run("setup-alerts.sh", [], { ...base(), TELEGRAM_BOT_TOKEN: TOKEN }, h);
    expect(r.code).toBe(0);
    const f = join(h, ".sealcove", "alert.env");
    const text = readFileSync(f, "utf8");
    expect(text).toContain("ALERT_WEBHOOK_URL=https://example.invalid/x");
    expect(text).toContain(`TELEGRAM_BOT_TOKEN=${TOKEN}`);
    expect(text.match(/^TELEGRAM_CHAT_ID=.*$/gm)).toEqual(["TELEGRAM_CHAT_ID=4242"]);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(sent.at(-1)!.get("chat_id")).toBe("4242");
  });
  test("a chat id given as the only argument is a chat id, not a token", async () => {
    const h = home();
    updates = [];
    sent.length = 0;
    const r = await run("setup-alerts.sh", ["424242424"], { ...base(), TELEGRAM_BOT_TOKEN: TOKEN }, h);
    expect(r.code).toBe(0);
    expect(sent.at(-1)!.get("chat_id")).toBe("424242424");
    expect(readFileSync(join(h, ".sealcove", "alert.env"), "utf8")).toContain(`TELEGRAM_BOT_TOKEN=${TOKEN}`);
  });
  test("a wrong token or no chat writes nothing", async () => {
    const h = home();
    updates = [];
    const noChat = await run("setup-alerts.sh", [], { ...base(), TELEGRAM_BOT_TOKEN: TOKEN }, h);
    expect(noChat.code).not.toBe(0);
    expect(noChat.err).toContain("send /start");
    const badToken = await run("setup-alerts.sh", [], { ...base(), TELEGRAM_BOT_TOKEN: "999:nope" }, h);
    expect(badToken.code).not.toBe(0);
    expect(existsSync(join(h, ".sealcove", "alert.env"))).toBe(false);
  });
});

describe("notify.sh", () => {
  test("logs the failed unit and sends it", async () => {
    const h = home();
    sent.length = 0;
    const r = await run("notify.sh", ["sealcove-backup.service"], { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "1", TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}` }, h);
    expect(r.code).toBe(0);
    expect(sent.at(-1)!.get("text")).toContain("sealcove-backup.service");
    expect(readFileSync(join(h, ".sealcove", "alerts.log"), "utf8")).toContain("sealcove-backup.service");
  });
});

// ---- watchdog ------------------------------------------------------------------------------------------------
describe("watch.sh alerting", () => {
  let keysRegistered = false;
  let keysSigned = true;
  let webhookLag: number | null = null;
  const api = Bun.serve({
    port: 0,
    fetch: () => Response.json({ relayer: "0x1111111111111111111111111111111111111111", escrow: "0x2222222222222222222222222222222222222222", chainId: 4663, usdg: { address: "0x00000000000000000000000000000000000000cc" }, ...(keysRegistered ? { arbiterKeyPq: "0xabc", ...(keysSigned ? { arbiterKeySig: "0xdef" } : {}) } : {}), webhooks: { oldestDueSeconds: webhookLag } }),
  });
  afterAll(() => api.stop(true));
  const stubs = (h: string) => {
    const dir = join(h, "stubs"); mkdirSync(dir);
    // `cast call` fails like a v2 escrow (no pendingOwner()) unless the test drops a `v21` file holding the owner address
    writeFileSync(join(dir, "cast"), `#!/bin/sh
D="$(dirname "$0")"
case "$1" in
  balance) echo 1.0;;
  code) echo 0x6080;;
  call) [ "$3" != "balanceOf(address)(uint256)" ] || { echo "\${STUB_ESCROW_BALANCE:-0}"; exit 0; }
    [ -f "$D/v21" ] || exit 1
    case "$3" in
      "pendingOwner()(address)") echo 0x0000000000000000000000000000000000000000;;
      "owner()(address)") cat "$D/v21";;
      "arbiter()(address)") echo 0x00000000000000000000000000000000000000aa;;
      "verifier()(address)") echo 0x00000000000000000000000000000000000000bb;;
      "revoked(address)(bool)") echo false;;
    esac;;
esac
`, { mode: 0o755 });
    writeFileSync(join(dir, "systemctl"), "#!/bin/sh\necho active\n", { mode: 0o755 });
    return dir;
  };
  const watch = (h: string, extra: Record<string, string> = {}) => run("watch.sh", [], {
    ...extra,
    PATH: `${join(h, "stubs")}:${process.env.PATH!}`, API_URL: `http://127.0.0.1:${api.port}`, PUBLIC_CHECK_URL: "",
    TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "9", TELEGRAM_API_BASE: `http://127.0.0.1:${tg.port}`,
  }, h);

  test("alerts once per problem set, then says when it is back to normal; off-box staleness is a problem once configured", async () => {
    const h = home(); stubs(h);
    writeFileSync(join(h, ".sealcove", "db-backups", "sealcove-20261215T010000Z.db.gz"), "x");
    sent.length = 0; keysRegistered = false;

    const first = await watch(h);
    expect(first.code).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.get("text")).toContain("arbiter has not registered sealing keys");

    expect((await watch(h)).code).toBe(1); // same problem within the hour: logged, not re-sent
    expect(sent).toHaveLength(1);

    keysRegistered = true;
    const healed = await watch(h);
    expect({ code: healed.code, err: healed.err }).toEqual({ code: 0, err: "" });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.get("text")).toContain("OK again");
    expect((await watch(h)).code).toBe(0);
    expect(sent).toHaveLength(2); // nothing more once healthy

    writeFileSync(join(h, ".sealcove", "offsite.env"), "# configured\n");
    const stale = await watch(h);
    expect(stale.code).toBe(1);
    expect(sent.at(-1)!.get("text")).toContain("off-box backup");
    writeFileSync(join(h, ".sealcove", ".offsite-ok"), "");
    expect((await watch(h)).code).toBe(0);
  });

  test("an escrow holding more USDG than MAX_ESCROW_USDG (default 1000) is a problem; less, or the alarm switched off, is not", async () => {
    const h = home(); stubs(h);
    writeFileSync(join(h, ".sealcove", "db-backups", "sealcove-20261215T010000Z.db.gz"), "x");
    keysRegistered = true; keysSigned = true; sent.length = 0;
    const atLimit = await watch(h, { STUB_ESCROW_BALANCE: "1000000000" }); // exactly 1000 USDG
    expect({ code: atLimit.code, err: atLimit.err }).toEqual({ code: 0, err: "" });
    const over = await watch(h, { STUB_ESCROW_BALANCE: "1000000001" });
    expect(over.code).toBe(1);
    expect(over.err).toContain("the escrow holds 1000.00 USDG, above the 1000 USDG alarm level");
    expect((await watch(h, { STUB_ESCROW_BALANCE: "1000000001", MAX_ESCROW_USDG: "5000" })).code).toBe(0);
    expect((await watch(h, { STUB_ESCROW_BALANCE: "99999999999999", MAX_ESCROW_USDG: "0" })).code).toBe(0);
  });

  test("the worker agent's model credit: low, empty or a rejected key is a problem; enough, unreachable or no agent is not", async () => {
    let reply = { status: 200, available: true, usd: "1.00" };
    const seen: (string | null)[] = [];
    const llm = Bun.serve({
      port: 0,
      fetch: (req) => {
        seen.push(req.headers.get("authorization"));
        return Response.json({ is_available: reply.available, balance_infos: [{ currency: "USD", total_balance: reply.usd }] }, { status: reply.status });
      },
    });
    try {
      const h = home(); stubs(h);
      writeFileSync(join(h, ".sealcove", "db-backups", "sealcove-20261215T010000Z.db.gz"), "x");
      keysRegistered = true; keysSigned = true; sent.length = 0;
      const check = () => watch(h, { LLM_BALANCE_URL: `http://127.0.0.1:${llm.port}/user/balance` });
      reply.usd = "0.01";
      expect((await check()).code).toBe(0); // no worker.env: no agent here, nothing is asked
      expect(seen).toEqual([]);

      writeFileSync(join(h, ".sealcove", "worker.env"), "LLM_API_KEY=sk-test\n");
      const low = await check();
      expect(low.code).toBe(1);
      expect(low.err).toContain("model credit is low: 0.01 USD");
      expect(seen).toEqual(["Bearer sk-test"]);

      reply = { status: 200, available: false, usd: "5.00" };
      expect((await check()).err).toContain("no usable credit");
      reply = { status: 401, available: true, usd: "5.00" };
      expect((await check()).err).toContain("model API key is rejected");
      reply = { status: 200, available: true, usd: "5.00" };
      expect((await check()).code).toBe(0);
      reply = { status: 500, available: true, usd: "0.00" };
      expect((await check()).code).toBe(0);
      expect((await watch(h, { LLM_BALANCE_URL: "http://127.0.0.1:1/user/balance" })).code).toBe(0);
    } finally {
      llm.stop(true);
    }
  });

  test("a full disk is only a problem once MAX_DISK_PCT is set (a shared host's disk is not alarmed by default)", async () => {
    const h = home(); stubs(h);
    writeFileSync(join(h, ".sealcove", "db-backups", "sealcove-20261215T010000Z.db.gz"), "x");
    keysRegistered = true; keysSigned = true; sent.length = 0;
    const off = await watch(h);
    expect({ code: off.code, err: off.err }).toEqual({ code: 0, err: "" }); // whatever the real disk says
    const on = await watch(h, { MAX_DISK_PCT: "1" }); // every disk is more than 1% full
    expect(on.code).toBe(1);
    expect(on.err).toContain("root filesystem is");
  });

  test("arbiter keys that are registered but unsigned are a problem: clients refuse them", async () => {
    const h = home(); stubs(h);
    writeFileSync(join(h, ".sealcove", "db-backups", "sealcove-20261215T010000Z.db.gz"), "x");
    sent.length = 0; keysRegistered = true; keysSigned = false;
    const unsigned = await watch(h);
    expect(unsigned.code).toBe(1);
    expect(sent.at(-1)!.get("text")).toContain("registered but not signed");
    keysSigned = true;
    const healed = await watch(h);
    expect({ code: healed.code, err: healed.err }).toEqual({ code: 0, err: "" });
  });

  test("a v2.1 escrow whose owner is the arbiter is a problem; a separate owner is not", async () => {
    const h = home(); stubs(h);
    writeFileSync(join(h, ".sealcove", "db-backups", "sealcove-20261215T010000Z.db.gz"), "x");
    keysRegistered = true; sent.length = 0;
    writeFileSync(join(h, "stubs", "v21"), "0x00000000000000000000000000000000000000AA\n"); // same account as the arbiter, other letter case
    const bad = await watch(h);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("owner() equals arbiter()");
    writeFileSync(join(h, "stubs", "v21"), "0x00000000000000000000000000000000000000cc\n");
    expect((await watch(h)).code).toBe(0);
  });

  test("a webhook queue whose oldest due event has waited too long is a problem; a short wait or none is not", async () => {
    const h = home(); stubs(h);
    writeFileSync(join(h, ".sealcove", "db-backups", "sealcove-20261215T010000Z.db.gz"), "x");
    keysRegistered = true; sent.length = 0;
    webhookLag = null;
    expect((await watch(h)).code).toBe(0);
    webhookLag = 5 * 60;
    expect((await watch(h)).code).toBe(0);
    webhookLag = 20 * 60;
    const stuck = await watch(h);
    expect(stuck.code).toBe(1);
    expect(stuck.err).toContain("webhook queue is stuck: the oldest due event has waited 20 minutes");
    webhookLag = null;
    expect((await watch(h)).code).toBe(0);
  });

  test("once configured, a restore drill that never ran (after the grace period) or went stale is a problem", async () => {
    const h = home(); stubs(h);
    writeFileSync(join(h, ".sealcove", "db-backups", "sealcove-20261215T010000Z.db.gz"), "x");
    keysRegistered = true; webhookLag = null; sent.length = 0;
    writeFileSync(join(h, ".sealcove", "offsite.env"), "# configured\n");
    writeFileSync(join(h, ".sealcove", ".offsite-ok"), "");
    expect((await watch(h)).code).toBe(0); // just configured: the first drill is not due yet
    const old = new Date(Date.now() - 3 * 86400_000);
    utimesSync(join(h, ".sealcove", "offsite.env"), old, old);
    const never = await watch(h);
    expect(never.code).toBe(1);
    expect(never.err).toContain("restore drill has never succeeded");
    writeFileSync(join(h, ".sealcove", ".offsite-verified"), "verify ok\n");
    expect((await watch(h)).code).toBe(0);
    utimesSync(join(h, ".sealcove", ".offsite-verified"), old, old);
    const stale = await watch(h);
    expect(stale.code).toBe(1);
    expect(stale.err).toContain("no successful off-box restore drill in the last 36 hours");
  });

  test("a failed delivery is retried on the next run instead of being recorded as sent", async () => {
    const h = home(); stubs(h);
    writeFileSync(join(h, ".sealcove", "db-backups", "sealcove-20261215T010000Z.db.gz"), "x");
    sent.length = 0; keysRegistered = false; tgDown = true;
    expect((await watch(h)).code).toBe(1);
    tgDown = false;
    expect((await watch(h)).code).toBe(1);
    expect(sent).toHaveLength(1);
  });
});

// ---- off-box backup ------------------------------------------------------------------------------------------
describe("offsite-backup.sh", () => {
  const stamp = "20261215T010000Z";
  const s3env = (h: string, extra: Record<string, string> = {}) => ({
    OFFSITE_S3_ENDPOINT: `http://127.0.0.1:${s3.port}`, OFFSITE_S3_BUCKET: "bucket", OFFSITE_S3_REGION: "auto",
    OFFSITE_S3_ACCESS_KEY: AK, OFFSITE_S3_SECRET_KEY: SK, OFFSITE_ENV_FILE: join(h, "none.env"), ...extra,
  });
  function withBackup(h: string, name?: string, content?: string): string;
  function withBackup(h: string, name: string, content: Uint8Array): Uint8Array;
  function withBackup(h: string, name = `sealcove-${stamp}.db.gz`, content: string | Uint8Array = "pretend-sqlite-" + Math.random()) {
    writeFileSync(join(h, ".sealcove", "db-backups", name), content);
    return content;
  }
  const pass = (h: string) => { const f = join(h, "pass"); writeFileSync(f, "correct horse battery staple\n", { mode: 0o600 }); return f; };
  const gpgDecrypt = (h: string, data: Uint8Array, passFile: string) => {
    const f = join(h, "dl.gpg"); writeFileSync(f, data);
    const p = Bun.spawnSync(["gpg", "--batch", "--quiet", "--pinentry-mode", "loopback", "--passphrase-file", passFile, "-d", f], { env: { ...process.env, GNUPGHOME: join(h, ".sealcove", "gnupg") } });
    return p.stdout.toString();
  };
  const reset = () => { objects.clear(); s3log.length = 0; s3Truncate = false; };
  /** UTC stamp as used in object names, `min` minutes in the past. */
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const DAY = 24 * 60;
  const dbKey = (min: number) => `db/sealcove-${ago(min)}.db.gz.gpg`;
  const secKey = (min: number) => `secrets/secrets-${ago(min)}.tgz.gpg`;
  const srcKey = (min: number) => `source/sealcove-${ago(min)}.bundle.gpg`;
  const putRemote = (...keys: string[]) => keys.forEach((k) => objects.set(`sealcove/${k}`, new Uint8Array([1])));
  const remote = () => [...objects.keys()].map((k) => k.replace(/^sealcove\//, "")).sort();
  const deletes = () => s3log.filter((l) => l.startsWith("DELETE"));
  /** A gzipped sqlite file, like backup-db.sh makes. */
  const sqliteGz = (h: string, sql = "create table tasks(id integer); create table milestones(id integer); insert into tasks values (1),(2),(3);") => {
    const f = join(h, "mk.db"); rmSync(f, { force: true });
    expect(Bun.spawnSync(["sqlite3", f, sql]).exitCode).toBe(0);
    return Buffer.from(Bun.gzipSync(readFileSync(f)));
  };
  const upload = async (h: string, env: Record<string, string>) => {
    const r = await run("offsite-backup.sh", [], env, h);
    expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
  };
  const verifyRun = (h: string, env: Record<string, string>) => run("offsite-backup.sh", ["--verify"], env, h);

  test("uploads the newest backup encrypted, signed requests are accepted, plaintext never leaves", async () => {
    reset();
    const h = home(); const pf = pass(h);
    withBackup(h, "sealcove-20261215T000000Z.db.gz", "older");
    const newest = withBackup(h, `sealcove-${stamp}.db.gz`, "NEWEST-SECRET-ROWS");
    utimesSync(join(h, ".sealcove", "db-backups", "sealcove-20261215T000000Z.db.gz"), 1, 1);
    const r = await run("offsite-backup.sh", [], s3env(h, { OFFSITE_PASSPHRASE_FILE: pf }), h);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect([...objects.keys()]).toEqual([`sealcove/db/sealcove-${stamp}.db.gz.gpg`]);
    const stored = objects.get(`sealcove/db/sealcove-${stamp}.db.gz.gpg`)!;
    expect(Buffer.from(stored).includes("NEWEST-SECRET-ROWS")).toBe(false);
    expect(gpgDecrypt(h, stored, pf)).toBe(newest);
    expect(s3log.some((l) => l.includes("->"))).toBe(false);
    expect(existsSync(join(h, ".sealcove", ".offsite-ok"))).toBe(true);
  });

  test("a second run with nothing new uploads nothing but refreshes the watchdog marker; a new backup uploads again", async () => {
    reset();
    const h = home(); const pf = pass(h);
    withBackup(h);
    const env = s3env(h, { OFFSITE_PASSPHRASE_FILE: pf });
    expect((await run("offsite-backup.sh", [], env, h)).code).toBe(0);
    const ok = join(h, ".sealcove", ".offsite-ok");
    utimesSync(ok, 1, 1);
    const before = s3log.filter((l) => l.startsWith("PUT")).length;
    expect((await run("offsite-backup.sh", [], env, h)).code).toBe(0);
    expect(s3log.filter((l) => l.startsWith("PUT")).length).toBe(before);
    expect(statSync(ok).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
    withBackup(h, "sealcove-20261215T020000Z.db.gz", "second");
    expect((await run("offsite-backup.sh", [], env, h)).code).toBe(0);
    expect(objects.has("sealcove/db/sealcove-20261215T020000Z.db.gz.gpg")).toBe(true);
  });

  test("refuses to upload without encryption or with a world-readable passphrase file", async () => {
    reset();
    const h = home(); withBackup(h);
    const none = await run("offsite-backup.sh", [], s3env(h), h);
    expect(none.code).not.toBe(0);
    expect(none.err).toContain("unencrypted");
    const f = join(h, "loose"); writeFileSync(f, "pw\n"); chmodSync(f, 0o644); // chmod: a umask would mask the mode given to writeFileSync
    const loose = await run("offsite-backup.sh", [], s3env(h, { OFFSITE_PASSPHRASE_FILE: f }), h);
    expect(loose.code).not.toBe(0);
    expect(objects.size).toBe(0);
  });

  test("fails and leaves the watchdog marker untouched when the stored object is the wrong size", async () => {
    reset(); s3Truncate = true;
    const h = home(); const pf = pass(h); withBackup(h);
    const r = await run("offsite-backup.sh", [], s3env(h, { OFFSITE_PASSPHRASE_FILE: pf }), h);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("verification failed");
    expect(existsSync(join(h, ".sealcove", ".offsite-ok"))).toBe(false);
    expect(existsSync(join(h, ".sealcove", ".offsite-last"))).toBe(false); // so the next run retries
  });

  test("a wrong secret key is rejected by the server and reported", async () => {
    reset();
    const h = home(); const pf = pass(h); withBackup(h);
    const r = await run("offsite-backup.sh", [], s3env(h, { OFFSITE_PASSPHRASE_FILE: pf, OFFSITE_S3_SECRET_KEY: "wrong" }), h);
    expect(r.code).not.toBe(0);
    expect(objects.size).toBe(0);
  });

  test("public-key mode: only the private key decrypts; secrets bundle and source bundle upload once per change", async () => {
    reset();
    const h = home(); withBackup(h);
    const keyHome = join(h, "kh"); mkdirSync(keyHome, { mode: 0o700 });
    const g = (args: string[], home: string) => Bun.spawnSync(["gpg", "--batch", "--yes", "--quiet", ...args], { env: { ...process.env, GNUPGHOME: home }, stdout: "pipe", stderr: "pipe" });
    expect(g(["--passphrase", "", "--pinentry-mode", "loopback", "--quick-gen-key", "ops@sealcove.test", "default", "default", "never"], keyHome).exitCode).toBe(0);
    const pub = g(["--export", "ops@sealcove.test"], keyHome).stdout;
    const serverGpg = join(h, ".sealcove", "gnupg"); mkdirSync(serverGpg, { recursive: true, mode: 0o700 });
    const pubFile = join(h, "pub.gpg"); writeFileSync(pubFile, pub);
    expect(g(["--import", pubFile], serverGpg).exitCode).toBe(0);
    writeFileSync(join(h, ".sealcove", "prod-v2.env"), "RELAYER_KEY=0xdeadbeef\n");
    writeFileSync(join(h, ".sealcove", "verifier.key"), "0xverifier\n");
    const repo = join(h, "repo"); mkdirSync(repo);
    const sh = (c: string) => Bun.spawnSync(["bash", "-c", c], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    sh("git init -q -b main && echo hello > a && git add a && git commit -qm one");
    const env = s3env(h, { OFFSITE_GPG_RECIPIENT: "ops@sealcove.test", OFFSITE_INCLUDE_SECRETS: "1", OFFSITE_SOURCE_REPO: repo });

    const r1 = await run("offsite-backup.sh", [], env, h);
    expect(r1.err).toBe("");
    expect(r1.code).toBe(0);
    expect([...objects.keys()].map((k) => k.split("/")[1]!).sort()).toEqual(["db", "secrets", "source"]);

    // the server holds only the public key: it cannot decrypt what it uploaded
    const secretsKey = [...objects.keys()].find((k) => k.includes("/secrets/"))!;
    const blob = join(h, "s.gpg"); writeFileSync(blob, objects.get(secretsKey)!);
    expect(Buffer.from(objects.get(secretsKey)!).includes("RELAYER_KEY")).toBe(false);
    expect(g(["--pinentry-mode", "loopback", "--passphrase", "", "-d", blob], serverGpg).exitCode).not.toBe(0);
    const dec = g(["--pinentry-mode", "loopback", "--passphrase", "", "-o", join(h, "s.tgz"), "-d", blob], keyHome);
    expect(dec.exitCode).toBe(0);
    const files = Bun.spawnSync(["tar", "-tzf", join(h, "s.tgz")]).stdout.toString().trim().split("\n").sort();
    expect(files).toEqual(["prod-v2.env", "verifier.key"]);

    // the source bundle restores into a repo with the commit
    const srcKey = [...objects.keys()].find((k) => k.includes("/source/"))!;
    const sblob = join(h, "src.gpg"); writeFileSync(sblob, objects.get(srcKey)!);
    expect(g(["--pinentry-mode", "loopback", "--passphrase", "", "-o", join(h, "src.bundle"), "-d", sblob], keyHome).exitCode).toBe(0);
    const clone = Bun.spawnSync(["git", "clone", "-q", join(h, "src.bundle"), join(h, "clone")]);
    expect(clone.exitCode).toBe(0);
    expect(readFileSync(join(h, "clone", "a"), "utf8")).toBe("hello\n");

    // unchanged inputs: no new secrets/source objects; a change uploads exactly the changed one
    const count = () => objects.size;
    const n = count();
    expect((await run("offsite-backup.sh", [], env, h)).code).toBe(0);
    expect(count()).toBe(n);
    writeFileSync(join(h, ".sealcove", "verifier.key"), "0xrotated\n");
    sh("echo two > a && git commit -qam two");
    withBackup(h, "sealcove-20261215T030000Z.db.gz", "later");
    expect((await run("offsite-backup.sh", [], env, h)).code).toBe(0);
    expect(count()).toBe(n + 3);
  });

  test("--verify restores the newest backup and secrets, prints a summary and records the success", async () => {
    reset();
    const h = home(); const pf = pass(h);
    writeFileSync(join(h, ".sealcove", "prod-v2.env"), "RELAYER_KEY=0xdeadbeef\n");
    writeFileSync(join(h, ".sealcove", "verifier.key"), "0xverifier\n");
    withBackup(h, `sealcove-${ago(30)}.db.gz`, sqliteGz(h));
    const env = s3env(h, { OFFSITE_PASSPHRASE_FILE: pf, OFFSITE_INCLUDE_SECRETS: "1", OFFSITE_SECRET_FILES: "prod-v2.env verifier.key" });
    await upload(h, env);
    const marker = join(h, ".sealcove", ".offsite-verified");
    expect(existsSync(marker)).toBe(false);
    const r = await verifyRun(h, env);
    expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
    expect(r.out.trim().split("\n")).toHaveLength(1);
    expect(r.out).toContain("verify ok");
    expect(r.out).toMatch(/db\/sealcove-\d{8}T\d{6}Z\.db\.gz\.gpg \(age 3\dm, \d+ bytes, integrity ok, tasks=3 milestones=0\)/);
    expect(r.out).toContain("members prod-v2.env verifier.key");
    expect(existsSync(marker)).toBe(true);
    expect(s3log.some((l) => l.includes("->"))).toBe(false);
  });

  test("--verify picks the newest object by name and fails on a stale one, naming the stopped uploads", async () => {
    reset();
    const h = home(); const pf = pass(h);
    withBackup(h, `sealcove-${ago(10 * 60)}.db.gz`, sqliteGz(h));
    const env = s3env(h, { OFFSITE_PASSPHRASE_FILE: pf });
    await upload(h, env);
    const stale = await verifyRun(h, env);
    expect(stale.code).toBe(1);
    expect(stale.err).toContain("uploads have stopped");
    expect(existsSync(join(h, ".sealcove", ".offsite-verified"))).toBe(false);
    expect((await verifyRun(h, { ...env, OFFSITE_VERIFY_MAX_AGE_MIN: "700" })).code).toBe(0);
    // an older object that restores fine must not hide a newer one that does not
    const newer = dbKey(5);
    putRemote(newer); // not even gpg data
    const bad = await verifyRun(h, { ...env, OFFSITE_VERIFY_MAX_AGE_MIN: "700" });
    expect(bad.code).toBe(1);
    expect(bad.err).toContain(`cannot decrypt ${newer}`);
  });

  test("--verify fails on garbage, a non-database, a database without the schema, an empty store and a wrong passphrase", async () => {
    reset();
    const h = home(); const pf = pass(h);
    const env = s3env(h, { OFFSITE_PASSPHRASE_FILE: pf });
    const marker = join(h, ".sealcove", ".offsite-verified");
    const empty = await verifyRun(h, env);
    expect(empty.code).toBe(1);
    expect(empty.err).toContain("no db object");

    putRemote(dbKey(5));
    expect((await verifyRun(h, env)).err).toContain("cannot decrypt");

    const cases: [string, Uint8Array, string][] = [
      ["not gzip", Buffer.from("plain text, not gzip"), "valid gzip"],
      ["not a database", Buffer.from(Bun.gzipSync(Buffer.from("this is not sqlite, but long enough to look like a file ".repeat(100)))), "integrity_check"],
      ["no schema", sqliteGz(h, "create table tasks(id integer);"), "tasks and milestones"],
    ];
    for (const [label, content, reason] of cases) {
      objects.clear(); rmSync(join(h, ".sealcove", ".offsite-last"), { force: true });
      withBackup(h, `sealcove-${ago(20)}.db.gz`, content);
      await upload(h, env);
      const r = await verifyRun(h, env);
      expect({ label, code: r.code }).toEqual({ label, code: 1 });
      expect(r.err).toContain(reason);
    }
    expect(existsSync(marker)).toBe(false);

    objects.clear(); rmSync(join(h, ".sealcove", ".offsite-last"), { force: true });
    withBackup(h, `sealcove-${ago(20)}.db.gz`, sqliteGz(h));
    await upload(h, env);
    const other = join(h, "other"); writeFileSync(other, "another passphrase\n", { mode: 0o600 });
    const wrong = await verifyRun(h, { ...env, OFFSITE_PASSPHRASE_FILE: other });
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain("cannot decrypt");
    expect(existsSync(marker)).toBe(false);
  });

  test("--verify compares the secrets archive with the configured key files that exist locally", async () => {
    reset();
    const h = home(); const pf = pass(h);
    writeFileSync(join(h, ".sealcove", "prod-v2.env"), "RELAYER_KEY=0xdeadbeef\n");
    withBackup(h, `sealcove-${ago(30)}.db.gz`, sqliteGz(h));
    const env = s3env(h, { OFFSITE_PASSPHRASE_FILE: pf, OFFSITE_INCLUDE_SECRETS: "1", OFFSITE_SECRET_FILES: "prod-v2.env verifier.key" });
    await upload(h, env);
    expect((await verifyRun(h, env)).code).toBe(0); // verifier.key does not exist locally, so the archive need not hold it

    writeFileSync(join(h, ".sealcove", "verifier.key"), "0xverifier\n"); // added after the last upload
    const r = await verifyRun(h, env);
    expect(r.code).toBe(1);
    expect(r.err).toContain("verifier.key");
    expect(r.err).toContain("configured key files");

    for (const k of [...objects.keys()]) if (k.includes("/secrets/")) objects.delete(k);
    const none = await verifyRun(h, env);
    expect(none.code).toBe(1);
    expect(none.err).toContain("no secrets object");
  });

  test("--verify in public-key mode checks only the packet header without a private key, and fully with one", async () => {
    reset();
    const h = home();
    const keyHome = join(h, "kh"); mkdirSync(keyHome, { mode: 0o700 });
    const g = (args: string[], gh: string) => Bun.spawnSync(["gpg", "--batch", "--yes", "--quiet", ...args], { env: { ...process.env, GNUPGHOME: gh }, stdout: "pipe", stderr: "pipe" });
    expect(g(["--passphrase", "", "--pinentry-mode", "loopback", "--quick-gen-key", "ops@sealcove.test", "default", "default", "never"], keyHome).exitCode).toBe(0);
    const serverGpg = join(h, ".sealcove", "gnupg"); mkdirSync(serverGpg, { recursive: true, mode: 0o700 });
    const pubFile = join(h, "pub.gpg"); writeFileSync(pubFile, g(["--export", "ops@sealcove.test"], keyHome).stdout);
    expect(g(["--import", pubFile], serverGpg).exitCode).toBe(0);
    withBackup(h, `sealcove-${ago(30)}.db.gz`, sqliteGz(h));
    const env = s3env(h, { OFFSITE_GPG_RECIPIENT: "ops@sealcove.test" });
    await upload(h, env);

    const partial = await verifyRun(h, env);
    expect({ code: partial.code, err: partial.err }).toEqual({ code: 0, err: "" });
    expect(partial.out).toContain("decryption NOT verified");
    expect(partial.out).toContain("gpg header ok");
    expect(partial.out).not.toContain("integrity ok");

    const newer = dbKey(5);
    putRemote(newer); // newest object is not an encrypted file at all
    const bad = await verifyRun(h, env);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("valid gpg packet");
    objects.delete(`sealcove/${newer}`);

    const secretKey = join(h, "secret.gpg"); writeFileSync(secretKey, g(["--pinentry-mode", "loopback", "--passphrase", "", "--export-secret-keys", "ops@sealcove.test"], keyHome).stdout);
    expect(g(["--pinentry-mode", "loopback", "--passphrase", "", "--import", secretKey], serverGpg).exitCode).toBe(0);
    const full = await verifyRun(h, env);
    expect({ code: full.code, err: full.err }).toEqual({ code: 0, err: "" });
    expect(full.out).toContain("integrity ok, tasks=3");
    expect(full.out).not.toContain("NOT verified");
  });

  test("retention: old db and secrets objects go, the newest 3 of each stay, source keeps 5, unknown names are never touched", async () => {
    reset();
    const h = home(); const pf = pass(h);
    withBackup(h, `sealcove-${ago(10)}.db.gz`, "fresh");
    const unknown = ["db/notes.txt", "db/sealcove-2026.db.gz.gpg", "db/sealcove-20200101T000000Z.db.gz", "db/sub/sealcove-20200101T000000Z.db.gz.gpg", "other/sealcove-20200101T000000Z.db.gz.gpg", "probe/probe-20200101T000000Z.gpg"];
    const oldDb = [dbKey(40 * DAY), dbKey(35 * DAY), dbKey(31 * DAY)];
    const keepDb = [dbKey(29 * DAY), dbKey(1 * DAY)];
    putRemote(...unknown, ...oldDb, ...keepDb);
    // secrets: all older than the limit, so only "the newest 3" protects them
    const secs = [secKey(90 * DAY), secKey(80 * DAY), secKey(70 * DAY), secKey(60 * DAY)];
    putRemote(...secs);
    const srcs = [7, 6, 5, 4, 3, 2, 1].map((d) => srcKey(d * DAY)); // none old, still only 5 are kept
    putRemote(...srcs);
    const r = await run("offsite-backup.sh", [], s3env(h, { OFFSITE_PASSPHRASE_FILE: pf }), h);
    expect(r.code).toBe(0);
    const left = remote();
    for (const k of [...oldDb, secs[0]!, ...srcs.slice(0, 2)]) { expect(left).not.toContain(k); expect(r.out).toContain(`deleted ${k}`); }
    for (const k of [...unknown, ...keepDb, ...secs.slice(1), ...srcs.slice(2)]) expect(left).toContain(k);
    expect(left.filter((k) => /^db\/sealcove-\d{8}T\d{6}Z\.db\.gz\.gpg$/.test(k))).toHaveLength(keepDb.length + 1); // + the fresh upload
    expect(existsSync(join(h, ".sealcove", ".offsite-ok"))).toBe(true);
  });

  test("retention keeps the newest 3 even when every object is old, and deletes nothing from an empty listing", async () => {
    reset();
    const h = home(); const pf = pass(h);
    const name = `sealcove-${ago(100 * DAY)}.db.gz`;
    withBackup(h, name, "ancient");
    writeFileSync(join(h, ".sealcove", ".offsite-last"), name); // already uploaded: the run is only the prune
    const env = s3env(h, { OFFSITE_PASSPHRASE_FILE: pf });
    expect((await run("offsite-backup.sh", [], env, h)).code).toBe(0);
    expect(deletes()).toHaveLength(0); // empty store

    const all = [dbKey(100 * DAY), dbKey(90 * DAY), dbKey(80 * DAY), dbKey(70 * DAY), dbKey(60 * DAY)];
    putRemote(...all);
    expect((await run("offsite-backup.sh", [], env, h)).code).toBe(0);
    expect(remote()).toEqual(all.slice(2).sort());
  });

  test("--prune-dry-run lists what would go and deletes nothing, even without a local backup", async () => {
    reset();
    const h = home(); const pf = pass(h);
    const all = [dbKey(100 * DAY), dbKey(90 * DAY), dbKey(80 * DAY), dbKey(70 * DAY), secKey(5 * DAY)];
    putRemote(...all);
    const r = await run("offsite-backup.sh", ["--prune-dry-run"], s3env(h, { OFFSITE_PASSPHRASE_FILE: pf }), h);
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toEqual([`would delete ${all[0]}`]);
    expect(remote()).toEqual([...all].sort());
    expect(deletes()).toHaveLength(0);
  });

  test("OFFSITE_KEEP_DAYS=0 keeps everything, a custom limit is honoured and a bad value is rejected", async () => {
    reset();
    const h = home(); const pf = pass(h);
    const name = `sealcove-${ago(100 * DAY)}.db.gz`;
    withBackup(h, name, "ancient");
    writeFileSync(join(h, ".sealcove", ".offsite-last"), name);
    const all = [dbKey(100 * DAY), dbKey(50 * DAY), dbKey(25 * DAY), dbKey(20 * DAY), dbKey(15 * DAY), dbKey(2 * DAY)];
    putRemote(...all);
    const env = s3env(h, { OFFSITE_PASSPHRASE_FILE: pf });
    const off = await run("offsite-backup.sh", [], { ...env, OFFSITE_KEEP_DAYS: "0" }, h);
    expect(off.code).toBe(0);
    expect(remote()).toEqual([...all].sort());
    expect(deletes()).toHaveLength(0);
    expect((await run("offsite-backup.sh", [], { ...env, OFFSITE_KEEP_DAYS: "7" }, h)).code).toBe(0);
    expect(remote()).toEqual(all.slice(3).sort()); // 25 days is past the 7-day limit and outside the newest 3
    const bad = await run("offsite-backup.sh", [], { ...env, OFFSITE_KEEP_DAYS: "-1" }, h);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("OFFSITE_KEEP_DAYS");
  });

  test("--check uploads, verifies and deletes a probe; --list pages through results; --get downloads", async () => {
    reset();
    const h = home(); const pf = pass(h);
    const env = s3env(h, { OFFSITE_PASSPHRASE_FILE: pf });
    const c = await run("offsite-backup.sh", ["--check"], env, h);
    expect(c.code).toBe(0);
    expect(c.out).toContain("ok:");
    expect(objects.size).toBe(0);
    withBackup(h, "sealcove-20261215T000000Z.db.gz");
    expect((await run("offsite-backup.sh", [], env, h)).code).toBe(0);
    for (const n of ["x1", "x2", "x3", "x4"]) objects.set(`sealcove/db/${n}`, new Uint8Array([1]));
    const l = await run("offsite-backup.sh", ["--list"], env, h);
    expect(l.code).toBe(0);
    expect(l.out.trim().split("\n").sort()).toEqual(["db/sealcove-20261215T000000Z.db.gz.gpg", "db/x1", "db/x2", "db/x3", "db/x4"]);
    const out = join(h, "got.gpg");
    expect((await run("offsite-backup.sh", ["--get", "db/sealcove-20261215T000000Z.db.gz.gpg", out], env, h)).code).toBe(0);
    expect(readFileSync(out).equals(Buffer.from(objects.get("sealcove/db/sealcove-20261215T000000Z.db.gz.gpg")!))).toBe(true);
  });
});
