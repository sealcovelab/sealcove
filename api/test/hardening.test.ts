import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContractFunctionRevertedError } from "viem";
import { IDENTITY_REGISTRY_ABI, ZERO_ADDRESS } from "@sealcove/core";
import { ChainError, agentControllersOf, collectLogs, waitForEscrow } from "../src/chain.ts";
import { isLoopbackHost, settingsFromEnv, siweHosts } from "../src/config.ts";
import { HttpError, readJson } from "../src/http.ts";
import { DEFAULT_LIMITS, RateLimiter, clientKey, limitsFromEnv } from "../src/limits.ts";
import { securityHeaders, serveStatic } from "../src/static.ts";

const OWNER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const WALLET = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

describe("static files stay inside their directory", () => {
  let root: string;
  let dirs: { siteDir: string; appDir: string };
  const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    serveStatic(new Request(`http://sealcove.test${path}`, { method, headers }), new URL(`http://sealcove.test${path}`), dirs);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "sealcove-static-"));
    const site = join(root, "site");
    const app = join(root, "app");
    mkdirSync(join(site, "assets"), { recursive: true });
    mkdirSync(join(site, "docs"), { recursive: true });
    mkdirSync(join(app, "dist", "sub"), { recursive: true });
    mkdirSync(join(app, "src"), { recursive: true });
    mkdirSync(join(root, "outside"));
    writeFileSync(join(site, "index.html"), "<h1>home</h1>");
    writeFileSync(join(site, "docs", "how-it-works.html"), "<h1>v2</h1>");
    writeFileSync(join(site, "how-it-works.html"), "<h1>stale v1</h1>");
    writeFileSync(join(site, "robots.txt"), "User-agent: *");
    writeFileSync(join(site, "assets", "site.js"), "console.log(1)");
    writeFileSync(join(site, ".env"), "SECRET=1");
    mkdirSync(join(site, ".well-known"));
    writeFileSync(join(site, ".well-known", "security.txt"), "Contact: https://example.test/report");
    writeFileSync(join(site, ".well-known", "mcp-registry-auth"), "v=MCPv1; k=ed25519; p=test");
    writeFileSync(join(site, ".well-known", "other"), "not public");
    writeFileSync(join(app, "index.html"), "<div id=app></div>");
    writeFileSync(join(app, "package.json"), '{"name":"app"}');
    writeFileSync(join(app, "src", "main.ts"), "export {}");
    writeFileSync(join(app, "dist", "main.js"), "entry");
    writeFileSync(join(app, "dist", "main.css"), "body{}");
    writeFileSync(join(app, "dist", "main-1k07e1mj.js"), "hashed entry");
    writeFileSync(join(app, "dist", "ccip-p8e9bqz9.js"), "chunk");
    writeFileSync(join(app, "dist", "sub", "x.js"), "nested");
    writeFileSync(join(app, "dist", ".hidden"), "dot");
    writeFileSync(join(root, "outside", "secret.txt"), "top secret");
    // Links planted inside the served trees that lead out of them.
    symlinkSync(join(app, "package.json"), join(app, "dist", "link.json"));
    symlinkSync(join(root, "outside"), join(site, "leak"));
    symlinkSync(join(root, "outside", "secret.txt"), join(site, "assets", "secret.js"));
    dirs = { siteDir: site, appDir: app };
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("serves what is public", async () => {
    expect((await get("/"))!.status).toBe(200);
    expect(await (await get("/app/dist/sub/x.js"))!.text()).toBe("nested");
    expect(await (await get("/app/"))!.text()).toBe("<div id=app></div>");
    expect((await get("/docs/how-it-works"))!.status).toBe(200);
  });

  test("B-3: traversal out of app/dist, however it is spelled, is refused", async () => {
    for (const p of [
      "/app/dist/..%2fpackage.json", // the one confirmed live: dist/.. is app/
      "/app/dist/..%2fsrc%2fmain.ts",
      "/app/dist/..%2f..%2fpackage.json",
      "/app/dist/%2e%2e/package.json",
      "/app/dist/%2e%2e%2fpackage.json",
      "/app/dist/../package.json",
      "/app/dist/%252e%252e%252fpackage.json", // double encoding decodes to a literal name nothing matches
      "/app/dist/%252e%252e/package.json",
      "/app/dist/..%5cpackage.json", // backslash
      "/app/dist/..\\package.json",
      "/app/dist/sub%5c..%5c..%5cpackage.json",
      "/app/dist/main.js%00.png", // NUL
      "/app/dist/%00",
      "/app/package.json",
      "/app/src/main.ts",
      "/app/dist/.hidden",
      "/app/.git/config",
    ]) {
      const res = await get(p);
      expect(res, p).toBeNull();
    }
  });

  test("B-3: a symlink inside the tree cannot lead out of it", async () => {
    expect(await get("/app/dist/link.json")).toBeNull();
    expect(await get("/leak/secret.txt")).toBeNull();
    expect(await get("/assets/secret.js")).toBeNull();
  });

  test("dotfiles are never served, on the site or under /app", async () => {
    expect(await get("/.env")).toBeNull();
    expect(await get("/assets/..%2f.env")).toBeNull();
  });

  test("from a dot directory only the listed .well-known files are served", async () => {
    expect((await get("/.well-known/mcp-registry-auth"))!.status).toBe(200);
    const ok = (await get("/.well-known/security.txt"))!;
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/plain");
    expect(await ok.text()).toBe("Contact: https://example.test/report");
    expect(await get("/.well-known/other")).toBeNull();
    expect(await get("/.well-known/")).toBeNull();
    expect(await get("/.well-known/security.txt/../other")).toBeNull();
  });

  test("W-2/A-14/W-6: assets and unhashed entry files revalidate, hashed chunks are immutable, html is no-cache", async () => {
    const asset = (await get("/assets/site.js"))!;
    expect(asset.headers.get("cache-control")).toBe("public, max-age=300, must-revalidate");
    expect(asset.headers.get("etag")).toMatch(/^W\//);
    expect(asset.headers.get("last-modified")).toBeTruthy();
    for (const p of ["/app/dist/main.js", "/app/dist/main.css"]) {
      expect((await get(p))!.headers.get("cache-control"), p).toBe("public, max-age=300, must-revalidate");
    }
    for (const p of ["/app/dist/main-1k07e1mj.js", "/app/dist/ccip-p8e9bqz9.js"]) {
      expect((await get(p))!.headers.get("cache-control"), p).toBe("public, max-age=31536000, immutable");
    }
    expect((await get("/"))!.headers.get("cache-control")).toBe("no-cache");
    expect((await get("/app/"))!.headers.get("cache-control")).toBe("no-cache");
    expect((await get("/robots.txt"))!.headers.get("cache-control")).toBe("public, max-age=3600, must-revalidate");
  });

  test("byte ranges: 206 with the slice, suffix ranges, 416 when unsatisfiable, ignored on HEAD", async () => {
    const whole = new Uint8Array(await (await get("/assets/site.js"))!.arrayBuffer());
    const size = whole.length;
    expect(size).toBeGreaterThan(10);
    expect((await get("/assets/site.js"))!.headers.get("accept-ranges")).toBe("bytes");
    const part = (await get("/assets/site.js", { range: "bytes=2-5" }))!;
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 2-5/${size}`);
    expect(part.headers.get("content-length")).toBe("4");
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(whole.slice(2, 6));
    const open = (await get("/assets/site.js", { range: "bytes=3-" }))!;
    expect(open.status).toBe(206);
    expect(new Uint8Array(await open.arrayBuffer())).toEqual(whole.slice(3));
    const tail = (await get("/assets/site.js", { range: "bytes=-4" }))!;
    expect(tail.headers.get("content-range")).toBe(`bytes ${size - 4}-${size - 1}/${size}`);
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(whole.slice(size - 4));
    const clamped = (await get("/assets/site.js", { range: `bytes=0-${size + 500}` }))!;
    expect(clamped.headers.get("content-range")).toBe(`bytes 0-${size - 1}/${size}`);
    for (const bad of [`bytes=${size}-`, "bytes=5-2", "bytes=-", "bytes=0-1,3-4", "items=0-1"]) {
      const r = (await get("/assets/site.js", { range: bad }))!;
      expect({ bad, status: r.status }).toEqual({ bad, status: 416 });
      expect(r.headers.get("content-range")).toBe(`bytes */${size}`);
    }
    expect((await get("/assets/site.js", { range: "bytes=0-1" }, "HEAD"))!.status).toBe(200);
  });

  test("conditional requests get 304 by ETag or Last-Modified", async () => {
    const first = (await get("/assets/site.js"))!;
    const etag = first.headers.get("etag")!;
    const modified = first.headers.get("last-modified")!;
    const byTag = (await get("/assets/site.js", { "if-none-match": etag }))!;
    expect(byTag.status).toBe(304);
    expect(await byTag.text()).toBe("");
    expect((await get("/assets/site.js", { "if-none-match": `"other", ${etag}` }))!.status).toBe(304);
    expect((await get("/assets/site.js", { "if-none-match": '"other"' }))!.status).toBe(200);
    expect((await get("/assets/site.js", { "if-modified-since": modified }))!.status).toBe(304);
    // Touched after the client's copy: a full response again.
    const file = join(dirs.siteDir, "assets", "site.js");
    const later = new Date(Date.now() + 120_000);
    utimesSync(file, later, later);
    expect((await get("/assets/site.js", { "if-modified-since": modified }))!.status).toBe(200);
    expect((await get("/assets/site.js", { "if-none-match": etag }))!.status).toBe(200);
    // HEAD carries the validators but no body.
    const head = (await get("/assets/site.js", {}, "HEAD"))!;
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  test("W-1: the retired v1 page moves permanently to the v2 page", async () => {
    for (const p of ["/how-it-works", "/how-it-works.html", "/how-it-works/"]) {
      const res = (await get(p))!;
      expect(res.status, p).toBe(301);
      expect(res.headers.get("location")).toBe("/docs/how-it-works.html");
    }
    expect((await get("/how-it-works?x=1"))!.headers.get("location")).toBe("/docs/how-it-works.html?x=1");
    expect((await get("/docs/how-it-works.html"))!.status).toBe(200);
  });
});

describe("security headers", () => {
  test("W-3/W-8: HSTS and upgrade-insecure-requests on https, no Google Fonts anywhere", () => {
    const h = securityHeaders("https://rpc.example", true);
    expect(h["strict-transport-security"]).toBe("max-age=15552000");
    expect(h["content-security-policy"]).toContain("upgrade-insecure-requests");
    expect(h["content-security-policy"]).toContain("connect-src 'self' https://rpc.example https://api.github.com;");
    expect(h["content-security-policy"]).not.toMatch(/google|gstatic/);
    expect(h["strict-transport-security"]).not.toMatch(/preload|includeSubDomains/i);
  });

  test("a plain-http deployment (dev stack) gets neither, so it stays reachable", () => {
    const h = securityHeaders("http://127.0.0.1:8545", false);
    expect(h["strict-transport-security"]).toBeUndefined();
    expect(h["content-security-policy"]).not.toContain("upgrade-insecure-requests");
  });
});

describe("client keys and rate limiters", () => {
  test("B-17: an IPv6 client is keyed by its /64, IPv4 and IPv4-mapped addresses by the address", () => {
    expect(clientKey("203.0.113.9")).toBe("203.0.113.9");
    expect(clientKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    const a = clientKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    expect(a).toBe(clientKey("2001:db8:1:2::1"));
    expect(a).toBe(clientKey("2001:0DB8:0001:0002:0000:0000:0000:0001"));
    expect(a).not.toBe(clientKey("2001:db8:1:3::1"));
    expect(clientKey("::1")).toBe(clientKey("0:0:0:0:1234::5"));
    expect(clientKey("fe80::1%eth0")).toBe(clientKey("fe80::2"));
  });

  test("a fixed window reports how long to wait; a limit of 0 switches the limiter off", () => {
    const l = new RateLimiter(2, 60);
    expect(l.check("a", 1000)).toBe(0);
    expect(l.check("a", 1010)).toBe(0);
    expect(l.check("a", 1020)).toBe(40);
    expect(l.check("b", 1020)).toBe(0);
    expect(l.check("a", 1060)).toBe(0);
    const off = new RateLimiter(0, 60);
    for (let i = 0; i < 100; i++) expect(off.check("a", 1000)).toBe(0);
  });

  test("a flood of distinct keys cannot grow the table without bound", () => {
    const l = new RateLimiter(1, 3600);
    for (let i = 0; i < 60_000; i++) l.check(`k${i}`, 1000);
    // internal table is bounded: the oldest half was dropped, so an early key is allowed again
    expect(l.check("k0", 1001)).toBe(0);
  });
});

describe("environment", () => {
  const base = {
    RELAYER_PRIVATE_KEY: "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
    ESCROW_ADDRESS: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    ARBITER_ADDRESS: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  };

  test("limits are tunable and validated", () => {
    expect(limitsFromEnv({})).toEqual(DEFAULT_LIMITS);
    const l = limitsFromEnv({ TASKS_PER_DAY_WALLET: "3", MAX_DB_MB: "0", RATE_WRITE_IP_PER_MIN: "7" });
    expect(l.tasksPerDayWallet).toBe(3);
    expect(l.maxDbMb).toBe(0);
    expect(l.writePerMinuteIp).toBe(7);
    expect(() => limitsFromEnv({ MAX_DB_MB: "-1" })).toThrow(/MAX_DB_MB/);
    expect(() => limitsFromEnv({ TASKS_PER_DAY_WALLET: "many" })).toThrow(/TASKS_PER_DAY_WALLET/);
  });

  test("B-18: sign-in hosts come from PUBLIC_URL and ALLOWED_HOSTS; a local deployment also allows localhost", () => {
    const prod = settingsFromEnv({ ...base, PUBLIC_URL: "https://sealcove.xyz/", ALLOWED_HOSTS: "www.sealcove.xyz, Alt.example:8443" });
    expect(siweHosts(prod.config).sort()).toEqual(["alt.example:8443", "sealcove.xyz", "www.sealcove.xyz"]);
    const local = settingsFromEnv({ ...base, PORT: "8793" });
    expect(siweHosts(local.config).sort()).toEqual(["127.0.0.1:8793", "[::1]:8793", "localhost:8793"]);
    expect(() => settingsFromEnv({ ...base, ALLOWED_HOSTS: "bad host!" })).toThrow(/ALLOWED_HOSTS/);
  });

  test("CANONICAL_HOST, RPC_URL_FALLBACKS", () => {
    expect(settingsFromEnv(base).config.canonicalHost).toBeNull();
    expect(settingsFromEnv({ ...base, CANONICAL_HOST: "SealCove.xyz" }).config.canonicalHost).toBe("sealcove.xyz");
    expect(settingsFromEnv(base).rpcFallbackUrls).toEqual([]);
    const s = settingsFromEnv({ ...base, RPC_URL_FALLBACKS: "https://a.example/rpc, https://b.example" });
    expect(s.rpcFallbackUrls).toEqual(["https://a.example/rpc", "https://b.example"]);
    expect(() => settingsFromEnv({ ...base, RPC_URL_FALLBACKS: "not a url" })).toThrow(/RPC_URL_FALLBACKS/);
    // Fallback URLs may carry keys: they are never part of the public config.
    expect(JSON.stringify(s.config)).not.toContain("b.example");
  });

  test("loopback hosts", () => {
    for (const h of ["localhost", "localhost:8793", "127.0.0.1:8793", "[::1]:8793", "[::1]"]) expect(isLoopbackHost(h), h).toBe(true);
    for (const h of ["sealcove.xyz", "127.0.0.1.evil.test", "localhost.evil.test", "10.0.0.1"]) expect(isLoopbackHost(h), h).toBe(false);
  });
});

describe("request bodies", () => {
  test("B-9: an over-long body without Content-Length is cut off as soon as it passes the cap", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024).fill(120));
        if (pulled >= 200) controller.close();
      },
    });
    const req = new Request("http://x.test/", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(req.headers.get("content-length")).toBeNull();
    let err: unknown;
    try {
      await readJson(req, 16 * 1024);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(413);
    expect(pulled).toBeLessThan(40);
  });

  test("a body under the cap parses; a declared length over it is refused unread", async () => {
    const ok = await readJson(new Request("http://x.test/", { method: "POST", body: JSON.stringify({ a: 1 }) }), 1024);
    expect(ok).toEqual({ a: 1 });
    const declared = new Request("http://x.test/", { method: "POST", body: "x".repeat(2000) });
    await expect(readJson(declared, 1024)).rejects.toMatchObject({ status: 413 });
  });
});

describe("identity registry reads (B-15)", () => {
  const reverted = () => new ContractFunctionRevertedError({ abi: IDENTITY_REGISTRY_ABI, functionName: "ownerOf", message: "ERC721NonexistentToken" });

  test("an unknown agent id is []; an unreachable RPC throws instead of looking like one", async () => {
    const unknown = { readContract: async () => Promise.reject(reverted()) };
    expect(await agentControllersOf(unknown as never, "7")).toEqual([]);

    const down = { readContract: async () => Promise.reject(new Error("fetch failed")) };
    await expect(agentControllersOf(down as never, "7")).rejects.toThrow("fetch failed");

    // The owner resolves, then the wallet read fails in transit: still an error, never "owner only".
    const half = {
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === "ownerOf") return OWNER;
        throw new Error("timeout");
      },
    };
    await expect(agentControllersOf(half as never, "7")).rejects.toThrow("timeout");
  });

  test("owner and registered agent wallet are both controllers; a missing wallet getter is fine", async () => {
    const both = {
      readContract: async ({ functionName }: { functionName: string }) => (functionName === "ownerOf" ? OWNER : WALLET),
    };
    expect(await agentControllersOf(both as never, "7")).toEqual([OWNER, WALLET]);
    const noWallet = {
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === "ownerOf") return OWNER;
        throw reverted();
      },
    };
    expect(await agentControllersOf(noWallet as never, "7")).toEqual([OWNER]);
    const zero = { readContract: async ({ functionName }: { functionName: string }) => (functionName === "ownerOf" ? OWNER : ZERO_ADDRESS) };
    expect(await agentControllersOf(zero as never, "7")).toEqual([OWNER]);
  });
});

describe("boot without a reachable RPC (O-8)", () => {
  const config = { arbiter: OWNER as `0x${string}`, verifier: null };

  test("waits with growing backoff until the escrow answers, then checks the settings", async () => {
    let calls = 0;
    const waits: number[] = [];
    const chain = {
      escrowSettings: async () => {
        if (++calls <= 3) throw new ChainError("reading the escrow settings failed: network down");
        return { arbiter: OWNER as `0x${string}`, verifier: ZERO_ADDRESS };
      },
    };
    await waitForEscrow(chain, config, { sleep: async (ms) => void waits.push(ms) });
    expect(calls).toBe(4);
    expect(waits).toEqual([2000, 4000, 8000]);
  });

  test("a configuration that disagrees with the escrow is fatal at once, not retried", async () => {
    let calls = 0;
    const chain = {
      escrowSettings: async () => {
        calls++;
        return { arbiter: WALLET as `0x${string}`, verifier: ZERO_ADDRESS };
      },
    };
    await expect(waitForEscrow(chain, config, { sleep: async () => {} })).rejects.toThrow(/not the escrow's arbiter/);
    expect(calls).toBe(1);
  });
});

describe("log reads for the reputation page", () => {
  test("a range the RPC refuses is read in halves, in order, each block once", async () => {
    const seen: [bigint, bigint][] = [];
    const read = async (from: bigint, to: bigint) => {
      seen.push([from, to]);
      if (to - from > 25_000n) throw new Error("block range too large");
      return Array.from({ length: Number(to - from) + 1 }, (_, i) => from + BigInt(i)).filter((n) => n % 10_000n === 0n);
    };
    const all = await collectLogs(read, 0n, 100_000n);
    expect(all).toEqual([0n, 10_000n, 20_000n, 30_000n, 40_000n, 50_000n, 60_000n, 70_000n, 80_000n, 90_000n, 100_000n]);
    expect(seen[0]).toEqual([0n, 100_000n]);
  });

  test("an RPC that always fails, or needs too many requests, is an error, never an empty result", async () => {
    await expect(collectLogs(async () => { throw new Error("down"); }, 0n, 1_000_000n, { budget: 100 })).rejects.toThrow("down");
    await expect(collectLogs(async (a, b) => { if (b - a > 10n) throw new Error("limit"); return []; }, 0n, 1_000_000n, { minSpan: 1n, budget: 8 })).rejects.toThrow("too large");
    expect(await collectLogs(async () => [], 5n, 4n)).toEqual([]);
  });
});
