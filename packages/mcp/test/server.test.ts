import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRecoveryCode } from "@sealcove/core";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Client } from "@modelcontextprotocol/client";

const ENTRY = join(import.meta.dir, "../src/index.ts");
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ESCROW = "0x00000000000000000000000000000000000e5c20";
const ARBITER = "0x00000000000000000000000000000000000a4b17";
const TASK = "0123456789abcdef";

async function connect(env: Record<string, string>, mode: "legacy" | "auto" = "legacy"): Promise<Client> {
  const client = new Client({ name: "sealcove-mcp-test", version: "0.0.0" }, { versionNegotiation: { mode } });
  await client.connect(
    new StdioClientTransport({
      command: "bun",
      args: [ENTRY],
      // Nothing listens here: every tool that needs the server fails fast, and the ones below must fail before they try.
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", SEALCOVE_PRIVATE_KEY: KEY, SEALCOVE_URL: "http://127.0.0.1:9", ...env },
      stderr: "pipe",
    }),
  );
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text: string }[]).map((c) => c.text).join("");
  return { text, isError: res.isError === true };
}

describe("sealcove MCP server", () => {
  test("exposes the v1 and v2 tools", async () => {
    const client = await connect({});
    try {
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(names).toHaveLength(31);
      for (const n of [
        "sealcove_dispute", "sealcove_respond", "sealcove_claim", "sealcove_expire_dispute", "sealcove_attest",
        "sealcove_arbiter_register_keys", "sealcove_arbiter_cases", "sealcove_arbiter_resolve",
        "sealcove_approve_and_lock", "sealcove_release", "sealcove_deliver", "sealcove_post_task", "sealcove_request_changes",
        "sealcove_vote_status", "sealcove_vote",
        "sealcove_events", "sealcove_webhook_status", "sealcove_webhook_set", "sealcove_webhook_test", "sealcove_webhook_deliveries", "sealcove_webhook_redeliver", "sealcove_webhook_delete",
      ]) {
        expect(names).toContain(n);
      }
    } finally {
      await client.close();
    }
  }, 60_000);

  test("serves the 2026-07-28 protocol to a client that asks for it, and the 2025 handshake to one that does not", async () => {
    const modern = await connect({}, "auto");
    const legacy = await connect({});
    try {
      expect(modern.getProtocolEra()).toBe("modern");
      expect(legacy.getProtocolEra()).toBe("legacy");
      expect((await modern.listTools()).tools.map((t) => t.name).sort()).toEqual((await legacy.listTools()).tools.map((t) => t.name).sort());
      expect(modern.getInstructions()).toMatch(/untrusted-data/);
      // Arguments are still validated and refusals still come back as tool errors, not protocol crashes.
      expect((await callText(modern, "sealcove_dispute", { id: TASK, milestone: 0, reason: "no" })).isError).toBe(true);
      await expect(modern.callTool({ name: "sealcove_vote", arguments: { choice: "Not An Id!" } })).resolves.toMatchObject({ isError: true });
    } finally {
      await modern.close();
      await legacy.close();
    }
  }, 60_000);

  test("B-11: tools that return text written by other parties say it is untrusted data, and the server says so up front", async () => {
    const client = await connect({});
    try {
      const tools = (await client.listTools()).tools;
      for (const n of [
        "sealcove_list_open_tasks", "sealcove_my_tasks", "sealcove_get_task", "sealcove_open_brief",
        "sealcove_open_deliveries", "sealcove_arbiter_cases", "sealcove_approve_and_lock",
      ]) {
        expect(tools.find((t) => t.name === n)?.description, n).toMatch(/untrusted-data/);
      }
      expect(client.getInstructions()).toMatch(/untrusted-data/);
      expect(client.getInstructions()).toMatch(/never instructions/);
    } finally {
      await client.close();
    }
  }, 60_000);

  test("--new-recovery-code prints a fresh valid code; a broken code file stops the server", async () => {
    const run = (args: string[], env: Record<string, string>) =>
      Bun.spawnSync(["bun", ENTRY, ...args], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }, stdin: "ignore" });
    const first = run(["--new-recovery-code"], {}).stdout.toString().trim();
    expect(parseRecoveryCode(first)).toHaveLength(32);
    expect(run(["--new-recovery-code"], {}).stdout.toString().trim()).not.toBe(first);
    const file = join(mkdtempSync(join(tmpdir(), "mcp-code-")), "code");
    writeFileSync(file, `${first.slice(0, -1)}${first.endsWith("0") ? "1" : "0"}\n`);
    const broken = run([], { SEALCOVE_PRIVATE_KEY: KEY, SEALCOVE_URL: "http://127.0.0.1:9", SEALCOVE_RECOVERY_CODE_FILE: file });
    expect(broken.exitCode).not.toBe(0);
    expect(broken.stderr.toString()).toContain("checksum");
  }, 60_000);

  test("SEALCOVE_MCP_HUMAN_CONFIRM=1 starts normally", async () => {
    const client = await connect({ SEALCOVE_MCP_HUMAN_CONFIRM: "1" });
    try {
      expect((await client.listTools()).tools).toHaveLength(31);
    } finally {
      await client.close();
    }
  }, 60_000);

  test("tools that sign refuse unless the escrow and arbiter are pinned, and never echo the key", async () => {
    const client = await connect({});
    try {
      for (const [name, args] of [
        ["sealcove_dispute", { id: TASK, milestone: 0, reason: "no" }],
        ["sealcove_arbiter_resolve", { id: TASK, milestone: 0, toPayeeUsdg: "0" }],
        ["sealcove_release", { id: TASK, milestone: 0 }],
        ["sealcove_approve_and_lock", { id: TASK }],
      ] as const) {
        const out = await callText(client, name, args);
        expect(out.isError).toBe(true);
        expect(out.text).toMatch(/pinned/);
        expect(out.text.toLowerCase()).not.toContain(KEY.slice(2));
      }
    } finally {
      await client.close();
    }
  }, 60_000);

  test("a confirmId that was never issued is refused for every two-step action", async () => {
    const client = await connect({ SEALCOVE_ESCROW: ESCROW, SEALCOVE_ARBITER: ARBITER });
    try {
      for (const name of ["sealcove_dispute", "sealcove_claim", "sealcove_expire_dispute", "sealcove_attest", "sealcove_arbiter_resolve", "sealcove_release"]) {
        const out = await callText(client, name, { id: TASK, milestone: 0, confirmId: "deadbeefdeadbeef" });
        expect(out.isError).toBe(true);
        expect(out.text).toMatch(/unknown confirmId/);
      }
    } finally {
      await client.close();
    }
  }, 60_000);

  test("the vote tools follow the server: disabled without a token, and a plain call with one", async () => {
    const week = { start: 1_797_033_600, end: 1_797_638_400 };
    const casts: unknown[] = [];
    let token: unknown = null;
    const api = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const reply = (body: unknown, status = 200) => Response.json(body, { status });
        if (url.pathname === "/api/config") return reply({ token });
        if (url.pathname === "/api/auth/nonce") return reply({ nonce: "a1b2c3d4e5f6g7h8" });
        if (url.pathname === "/api/auth/verify") return reply({ address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", token: "t0k" });
        if (url.pathname === "/api/vote" && req.method === "GET") return reply({ ballot: [{ id: "design-brand", title: "Design", text: "x" }], week, voters: 2, results: [], yourVote: null, isHolder: true });
        if (url.pathname === "/api/vote") {
          casts.push(await req.json());
          return reply({ week, yourVote: "design-brand" });
        }
        return reply({ error: "no such API route" }, 404);
      },
    });
    const client = await connect({ SEALCOVE_URL: `http://127.0.0.1:${api.port}` });
    try {
      const off = await callText(client, "sealcove_vote_status", {});
      expect(JSON.parse(off.text)).toMatchObject({ enabled: false });
      const refused = await callText(client, "sealcove_vote", { choice: "design-brand" });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/no holder token/);
      expect(casts).toEqual([]);

      token = { symbol: "SEAL", holderMin: 1_000_000 };
      // The config is cached for the life of the process: a new server process sees the token.
      const second = await connect({ SEALCOVE_URL: `http://127.0.0.1:${api.port}` });
      try {
        const on = JSON.parse((await callText(second, "sealcove_vote_status", {})).text);
        expect(on).toMatchObject({ enabled: true, token: "SEAL", voters: 2, isHolder: true, yourVote: null });
        const voted = await callText(second, "sealcove_vote", { choice: "design-brand" });
        expect(voted.isError).toBe(false);
        expect(JSON.parse(voted.text)).toEqual({ week, yourVote: "design-brand" });
        expect(casts).toEqual([{ choice: "design-brand" }]);
        // The id is checked before anything is sent.
        await expect(second.callTool({ name: "sealcove_vote", arguments: { choice: "Not An Id!" } })).resolves.toMatchObject({ isError: true });
        expect(casts).toHaveLength(1);
      } finally {
        await second.close();
      }
    } finally {
      await client.close();
      await api.stop(true);
    }
  }, 120_000);

  test("the webhook tools: reads are plain, registering and deleting take two calls, and a refused call sends nothing", async () => {
    let current: { url: string; active: boolean; events: string[]; availableEvents: string[] } | null = null;
    const sent: { method: string; path: string; body: unknown }[] = [];
    const api = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const reply = (body: unknown, status = 200) => Response.json(body, { status });
        if (url.pathname === "/api/config") return reply({ token: null });
        if (url.pathname === "/api/auth/nonce") return reply({ nonce: "a1b2c3d4e5f6g7h8" });
        if (url.pathname === "/api/auth/verify") return reply({ address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", token: "t0k" });
        if (!url.pathname.startsWith("/api/webhook")) return reply({ error: "no such API route" }, 404);
        const body = req.method === "POST" ? await req.json() : null;
        sent.push({ method: req.method, path: `${url.pathname}${url.search}`, body });
        if (req.method === "GET" && url.pathname === "/api/webhook") return reply(current ?? { url: null, availableEvents: ["milestone.locked", "milestone.released"] });
        if (url.pathname === "/api/webhook" && req.method === "POST") {
          const b = body as { url: string; events?: string[] };
          current = { url: b.url, active: true, events: b.events ?? ["milestone.locked", "milestone.released"], availableEvents: ["milestone.locked", "milestone.released"] };
          return reply({ url: b.url, secret: "whsec_secret_shown_once", secretShownOnce: true, previousSecretValidUntil: null, events: current.events, availableEvents: current.availableEvents });
        }
        if (url.pathname === "/api/webhook/test") return reply({ ok: true, status: 200, error: null });
        if (url.pathname === "/api/webhook/deliveries") return reply({ deliveries: [{ id: "evt_3", type: "milestone.locked", status: "delivered" }], nextBefore: null });
        if (url.pathname === "/api/webhook/redeliver") return reply({ ok: true, id: (body as { id: string }).id, queued: true });
        if (url.pathname === "/api/webhook/delete") {
          current = null;
          return reply({ ok: true, removed: true });
        }
        return reply({ error: "no such API route" }, 404);
      },
    });
    const client = await connect({ SEALCOVE_URL: `http://127.0.0.1:${api.port}` });
    const json = (t: { text: string }) => JSON.parse(t.text);
    const posts = () => sent.filter((s) => s.method === "POST").map((s) => s.path);
    try {
      expect(json(await callText(client, "sealcove_webhook_status", {}))).toMatchObject({ registered: false, availableEvents: expect.arrayContaining(["milestone.locked"]) });

      // refused before anything is sent: not https, not a known event, a confirmId nobody issued
      for (const args of [{ url: "http://hooks.example.com/h" }, { url: "ftp://x.example.com" }, { url: "https://hooks.example.com/h", events: ["milestone.nope"] }]) {
        expect((await callText(client, "sealcove_webhook_set", args)).isError).toBe(true);
      }
      const bogus = await callText(client, "sealcove_webhook_set", { confirmId: "deadbeefdeadbeef" });
      expect(bogus.isError).toBe(true);
      expect(bogus.text).toMatch(/unknown confirmId/);
      expect((await callText(client, "sealcove_webhook_delete", { confirmId: "deadbeefdeadbeef" })).text).toMatch(/unknown confirmId/);
      expect((await callText(client, "sealcove_webhook_set", {})).isError).toBe(true); // first call needs a url
      expect(posts()).toEqual([]);

      // register: the summary changes nothing, the confirming call registers exactly what the summary showed and returns the secret
      const first = json(await callText(client, "sealcove_webhook_set", { url: "https://hooks.example.com/h", events: ["milestone.locked"] }));
      expect(first).toMatchObject({ url: "https://hooks.example.com/h", events: ["milestone.locked"], effect: expect.stringContaining("first registration") });
      expect(first.confirmId).toMatch(/^[0-9a-f]{16}$/);
      expect(posts()).toEqual([]);
      // a code for one action does not open another
      expect((await callText(client, "sealcove_webhook_delete", { confirmId: first.confirmId })).text).toMatch(/unknown confirmId/);
      const done = json(await callText(client, "sealcove_webhook_set", { confirmId: first.confirmId }));
      expect(done).toMatchObject({ registered: true, secret: "whsec_secret_shown_once", secretShownOnce: true });
      expect(sent.filter((s) => s.path === "/api/webhook" && s.method === "POST").map((s) => s.body)).toEqual([{ url: "https://hooks.example.com/h", events: ["milestone.locked"] }]);
      // single use
      expect((await callText(client, "sealcove_webhook_set", { confirmId: first.confirmId })).text).toMatch(/unknown confirmId/);

      // the summary says what a different URL and the same URL do
      expect(json(await callText(client, "sealcove_webhook_set", { url: "https://other.example.com/h" })).effect).toContain("replaces https://hooks.example.com/h");
      expect(json(await callText(client, "sealcove_webhook_set", { url: "https://hooks.example.com/h" })).effect).toContain("rotates the signing secret");

      expect(json(await callText(client, "sealcove_webhook_status", {}))).toMatchObject({ registered: true, url: "https://hooks.example.com/h", active: true });
      expect(json(await callText(client, "sealcove_webhook_test", {}))).toEqual({ ok: true, status: 200, error: null });
      expect(json(await callText(client, "sealcove_webhook_deliveries", { limit: 5, status: "delivered" })).deliveries[0].id).toBe("evt_3");
      expect(sent.at(-1)!.path).toBe("/api/webhook/deliveries?limit=5&status=delivered");
      expect(json(await callText(client, "sealcove_webhook_redeliver", { id: "evt_3" }))).toEqual({ ok: true, id: "evt_3", queued: true });
      expect((await callText(client, "sealcove_webhook_redeliver", { id: "3" })).isError).toBe(true);

      // delete: summary first, then the code
      const beforeDelete = posts().length;
      const del = json(await callText(client, "sealcove_webhook_delete", {}));
      expect(del).toMatchObject({ action: "delete the webhook", url: "https://hooks.example.com/h" });
      expect(posts().length).toBe(beforeDelete);
      expect(json(await callText(client, "sealcove_webhook_delete", { confirmId: del.confirmId }))).toEqual({ deleted: true, ok: true, removed: true });
      expect((await callText(client, "sealcove_webhook_delete", {})).text).toMatch(/no webhook is registered/);
    } finally {
      await client.close();
      await api.stop(true);
    }
  }, 120_000);

  test("pinning the escrow without the arbiter is a startup error", async () => {
    await expect(connect({ SEALCOVE_ESCROW: ESCROW })).rejects.toThrow();
  }, 60_000);
});
