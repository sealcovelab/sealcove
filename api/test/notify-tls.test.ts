import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSender } from "../src/notify.ts";

/**
 * The delivery path over a real TLS connection: pinned lookup, certificate and host-name verification, headers, body,
 * redirects. The server is on this machine, so the sender gets the two test seams (loopback allowed, our CA trusted);
 * everything else is the production code.
 */
const HOST = "hooks.example.test";
let ca = "";
let server: ReturnType<typeof Bun.serve>;
const seen: { method: string; path: string; host: string | null; type: string | null; agent: string | null; custom: string | null; body: string }[] = [];
let mode: "ok" | "503" | "redirect" = "ok";

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "notify-tls-"));
  const made = Bun.spawnSync([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`,
    "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
  ]);
  if (made.exitCode !== 0) throw new Error(`openssl failed: ${made.stderr.toString()}`);
  ca = readFileSync(join(dir, "cert.pem"), "utf8");
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: Bun.file(join(dir, "cert.pem")), key: Bun.file(join(dir, "key.pem")) },
    async fetch(req) {
      const url = new URL(req.url);
      seen.push({ method: req.method, path: `${url.pathname}${url.search}`, host: req.headers.get("host"), type: req.headers.get("content-type"), agent: req.headers.get("user-agent"), custom: req.headers.get("x-sealcove-event"), body: await req.text() });
      if (mode === "503") return new Response("down", { status: 503 });
      if (mode === "redirect") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
      return new Response("ok");
    },
  });
});
afterAll(() => server.stop(true));

const loopback = async () => ["127.0.0.1"];
const allowAll = () => false;

describe("delivery over TLS", () => {
  test("POSTs the signed body to the vetted address, verifying the certificate for the URL's own host name", async () => {
    seen.length = 0;
    mode = "ok";
    const send = makeSender(loopback, { isPrivate: allowAll, ca });
    const r = await send(`https://${HOST}:${server.port}/hook/path?x=1`, '{"a":1}', { "x-sealcove-event": "milestone.locked" });
    expect(r).toEqual({ status: 200 });
    expect(seen).toEqual([{ method: "POST", path: "/hook/path?x=1", host: `${HOST}:${server.port}`, type: "application/json", agent: "SeaLCove-Webhook/1", custom: "milestone.locked", body: '{"a":1}' }]);
  });

  test("a certificate we do not trust, or one for another host name, is refused before anything is sent", async () => {
    seen.length = 0;
    mode = "ok";
    const untrusted = await makeSender(loopback, { isPrivate: allowAll })(`https://${HOST}:${server.port}/`, "{}", {});
    expect("error" in untrusted).toBe(true);
    const wrongName = await makeSender(loopback, { isPrivate: allowAll, ca })(`https://other.example.test:${server.port}/`, "{}", {});
    expect("error" in wrongName && /altname|hostname|identity|match/i.test(wrongName.error)).toBe(true);
    expect(seen).toEqual([]);
  });

  test("a non-2xx answer comes back as its status; a redirect is reported, never followed", async () => {
    const send = makeSender(loopback, { isPrivate: allowAll, ca });
    seen.length = 0;
    mode = "503";
    expect(await send(`https://${HOST}:${server.port}/`, "{}", {})).toEqual({ status: 503 });
    mode = "redirect";
    expect(await send(`https://${HOST}:${server.port}/`, "{}", {})).toEqual({ status: 302 });
    expect(seen.length).toBe(2); // the redirect target was not requested
  });

  test("with the production address policy the same server is out of reach", async () => {
    seen.length = 0;
    const r = await makeSender(loopback, { ca })(`https://${HOST}:${server.port}/`, "{}", {});
    expect("error" in r && /private/.test(r.error)).toBe(true);
    expect(seen).toEqual([]);
  });
});
